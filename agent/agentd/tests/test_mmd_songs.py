"""motion.mmd_songs sorts what a user picked into songs; `read` tells what each file holds in place of a VMD reader."""
from pathlib import Path
import sys
import tempfile
import unittest
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from motion import mmd_songs
from motion.zip_import import Failure


def read(path):
    """A file's text is `<kind> <seconds>`, `both` a body with a camera, or the reason it does not read."""
    kind, _, seconds = path.read_text(encoding="utf-8").partition(" ")
    if not seconds: raise ValueError(kind + ": detail")
    frames = round(float(seconds) * 30)
    return dict(bones=100 * (kind in ("body", "both")), cameras=kind in ("camera", "both"), morphs=kind == "face", gaze=False, prop=False, model="", frames=frames,
                camera_frames=frames)


def look(source, model):
    """A model file's text is `person`, `prop` or `stage`, with its picture after it, or the reason it does not read."""
    path = source / model if source.is_dir() else source; kind, *pictures = path.read_text(encoding="utf-8").split()
    if kind not in ("person", "prop", "stage"): raise ValueError(kind)
    return kind == "person", kind != "prop", [path.parent / name for name in pictures]


class MmdSongsTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / "picked"

    def put(self, files):
        for name, held in files.items():
            path = self.root / name; path.parent.mkdir(parents=True, exist_ok=True); path.write_text(held, encoding="utf-8")

    def scan(self, *names):
        return mmd_songs.scan([self.root / name for name in names] or [self.root], Path(self.temp.name) / "unpacked", read, look)

    def songs(self, *names):
        """{title: the names of its body, camera, face and music as suggested}"""
        def chosen(song, kind, key):
            suggested = song["suggested"]
            index = suggested["body"] if key == "body" else suggested["media"][suggested["body"]][key]
            return None if index is None else song[kind][index]["name"]
        return {s["title"]: tuple(chosen(s, *k) for k in (("bodies", "body"), ("cameras", "camera"), ("faces", "face"), ("audio", "audio")))
                for s in self.scan(*names)["songs"]}

    def test_a_folder_of_songs_is_one_song_per_folder_with_what_lies_in_its_subfolders(self):
        self.put({"Orange/dance.vmd": "body 200", "Orange/Camera/cam.vmd": "camera 200", "Orange/Audio/inst.wav": "",
                  "Gift/v1/gift.vmd": "body 100", "Gift/v1/lip.vmd": "face 100"})
        self.assertEqual(self.songs(), {"Orange": ("dance.vmd", "cam.vmd", None, "inst.wav"), "Gift": ("gift.vmd", None, "lip.vmd", None)})

    def test_the_dancers_of_one_song_stay_together_and_a_corrected_motion_below_joins_them(self):
        self.put({"Duo/miku.vmd": "body 200", "Duo/rin.vmd": "body 190", "Duo/song.wav": "", "Duo/for long skirts/miku.vmd": "body 200"})
        [song] = self.scan("Duo")["songs"]
        self.assertEqual((song["title"], len(song["bodies"])), ("Duo", 3))

    def test_a_large_collection_of_equal_length_dances_is_not_one_show_without_a_shared_track(self):
        folders = "Amber Blue Cherry Dusk Evening Forest Grass Hills Island June Lake Night".split()
        self.put({f"{name}/dance.vmd": "body 60" for name in folders})
        chosen = [s["bodies"][s["suggested"]["body"]] for s in self.scan()["songs"]]
        self.assertCountEqual([Path(body["path"]).parent.name for body in chosen], folders)
        self.put({"camera.vmd": "camera 60"})
        [song] = self.scan()["songs"]
        self.assertEqual((len(song["bodies"]), song["suggested"]["media"][0]["camera"]), (len(folders), 0))

    def test_files_picked_by_hand_get_the_music_and_camera_of_their_own_name_and_no_other(self):
        self.put({"orange motion.vmd": "body 200", "orange camera.vmd": "camera 200", "orange.wav": "", "wavefile.vmd": "body 90", "gift.wav": ""})
        picked = [path.name for path in self.root.iterdir()]
        self.assertEqual(self.songs(*picked), {"orange motion": ("orange motion.vmd", "orange camera.vmd", None, "orange.wav"),
                                               "wavefile": ("wavefile.vmd", None, None, None)})
        self.assertEqual([len(s["audio"]) for s in self.scan(*picked)["songs"]], [2, 2], "the user may still choose the others")

    def test_a_dancers_own_camera_is_chosen_unless_a_camera_file_fits(self):
        self.put({"Duo/a.vmd": "both 200", "Duo/b.vmd": "body 200", "Solo/a.vmd": "both 100", "Solo/a cam.vmd": "camera 100"})
        self.assertEqual(self.songs(), {"Duo": ("a.vmd", "a.vmd", None, None), "Solo": ("a.vmd", "a cam.vmd", None, None)})

    def music(self, *names):
        """The names of the music and the vocal suggested for each body of the one song picked."""
        [song] = self.scan(*names)["songs"]
        name = lambda i: None if i is None else song["audio"][i]["name"]
        return [(name(m["audio"]), name(m["vocal"])) for m in song["suggested"]["media"]]

    def test_the_full_song_comes_before_its_accompaniment_and_an_accompaniment_brings_its_vocal(self):
        for files, chosen in ((("Song (off vocal).wav", "Song.wav"), ("Song.wav", None)),
                              (("Song off_vocal.wav", "Song (on vocal).wav"), ("Song (on vocal).wav", None)),
                              (("人声.wav", "伴奏.wav"), ("伴奏.wav", "人声.wav")),
                              (("Song_Vocals.wav", "SongInst.wav"), ("SongInst.wav", "Song_Vocals.wav")),
                              (("カラオケ.wav",), ("カラオケ.wav", None)), (("Song vocal.wav",), ("Song vocal.wav", None)),
                              (("Instinct.wav", "Instinct (Instrumental).wav"), ("Instinct.wav", None)),
                              (("A VOCALOID song.wav", "A VOCALOID song -offvocal-.wav"), ("A VOCALOID song.wav", None)),
                              (("Song (Off Vocal Ver.).wav", "Song.wav"), ("Song.wav", None)),
                              (("Song Off Vocal Ver.wav", "Song Vocal.wav"), ("Song Off Vocal Ver.wav", "Song Vocal.wav")),
                              (("Karaoke Night -inst-.wav", "Karaoke Night (vocal ver.).wav"), ("Karaoke Night (vocal ver.).wav", None)),
                              (("Song (vocal off).wav", "Song vocal.wav"), ("Song (vocal off).wav", "Song vocal.wav")),
                              (("Song ボーカル無し.wav", "Song ボーカル.wav"), ("Song ボーカル無し.wav", "Song ボーカル.wav")),
                              (("Song オフボーカル.wav", "Song オンボーカル.wav"), ("Song オンボーカル.wav", None)),
                              (("Song_ヴォーカルオフ.wav", "Song_ヴォーカルオン.wav"), ("Song_ヴォーカルオン.wav", None)),
                              (("Song オフボーカル.wav", "Song ボーカルオンリー.wav"), ("Song オフボーカル.wav", "Song ボーカルオンリー.wav")),
                              (("Song_伴奏.wav", "Song_有人声.wav"), ("Song_有人声.wav", None)), (("Song_伴奏.wav", "Song_带人声.wav"), ("Song_带人声.wav", None)),
                              (("Song_伴奏.wav", "Song_含人声.wav"), ("Song_含人声.wav", None)), (("Song_无人声版.wav", "Song_人声版.wav"), ("Song_人声版.wav", None)),
                              (("Carry On (inst).wav", "Carry On (vocal).wav"), ("Carry On (inst).wav", "Carry On (vocal).wav")),
                              (("Switch Off - inst.wav", "Switch Off - vocal.wav"), ("Switch Off - inst.wav", "Switch Off - vocal.wav")),
                              (("Karaoke Night (Instrumental).wav", "Karaoke Night (Vocals).wav"), ("Karaoke Night (Instrumental).wav", "Karaoke Night (Vocals).wav")),
                              (("Song_伴奏.wav", "Song_纯人声版.wav"), ("Song_伴奏.wav", "Song_纯人声版.wav")), (("Song_伴奏.wav", "Song_只有人声.wav"), ("Song_伴奏.wav", "Song_只有人声.wav")),
                              (("ライオン_伴奏.wav", "ライオン_ボーカル.wav"), ("ライオン_伴奏.wav", "ライオン_ボーカル.wav")),
                              (("Song (Instrumental with backing vocals).wav", "Song vocal.wav"), ("Song (Instrumental with backing vocals).wav", "Song vocal.wav")),
                              (("Song_伴奏(去除人声).wav", "Song_人声.wav"), ("Song_伴奏(去除人声).wav", "Song_人声.wav")),
                              (("Song (off  vocal).wav", "Song vocal.wav"), ("Song (off  vocal).wav", "Song vocal.wav"))):
            with self.subTest(files), tempfile.TemporaryDirectory() as root:
                self.root = Path(root) / "picked"
                self.put({"Song/dance.vmd": "body 200", **{"Song/" + name: "" for name in files}})
                self.assertEqual(self.music("Song"), [chosen])

    def test_each_dancer_of_one_song_gets_the_vocal_of_her_own(self):
        self.put({"Duo/miku.vmd": "body 200", "Duo/rin.vmd": "body 190", "Duo/miku vocal.wav": "", "Duo/rin vocal.wav": "", "Duo/inst.wav": ""})
        self.assertEqual(self.music("Duo"), [("inst.wav", "miku vocal.wav"), ("inst.wav", "rin vocal.wav")])
        for bodies, vocals, chosen in ((("Song_Miku", "Song_Rin"), ("Song_miku_vocal", "Song_rin_vocal"), (0, 1)),
                                       (("Bad Apple_A", "Bad Apple_B"), ("Bad Apple_A_vocal", "Bad Apple_B_vocal"), (0, 1)),
                                       (("A Day_A", "A Day_B"), ("A Day_A_vocal", "A Day_B_vocal"), (0, 1)),
                                       (("Song_DancerA_v1.1", "Song_DancerB_v1.2"), ("DancerA_Vocal_v1.2", "dancerb_vocal"), (0, 1)),
                                       (("Song_Karin", "Song_Rin"), ("1 rin vocal", "2 karin vocal"), (1, 0)),
                                       (("極楽浄土ミク", "極楽浄土リン"), ("ミクボーカル", "リンボーカル"), (0, 1)),
                                       (("Song_Miku", "Song_Rin"), ("Song_miku_vocal", "Song_vocal"), (0, 1)),
                                       (("Song_Miku", "Song_Rin"), ("Song_miku_rin_vocal",), (0, 0)),
                                       (("Song_Miku", "Song_Rin"), ("Song feat. Miku_vocal",), (0, 0)),
                                       (("Song_Miku", "Song_Rin", "Song_Luka"), ("Song_miku_vocal", "Song_rin_vocal"), (None, 0, 1)),
                                       (("Song_Miku", "Song_Rin"), ("Song_vocal", "Song_vocal_2"), (0, 0)),
                                       (("Song_Rin",), ("Song_miku_vocal", "Song_rin_vocal"), (1,))):
            with self.subTest(bodies=bodies, vocals=vocals), tempfile.TemporaryDirectory() as root:
                self.root = Path(root) / "picked"
                self.put({**{f"Duo/{name}.vmd": "body 200" for name in bodies}, **{f"Duo/{name}.wav": "" for name in (*vocals, "inst")}})
                self.assertEqual(self.music("Duo"), [("inst.wav", None if i is None else vocals[i] + ".wav") for i in chosen])
        self.put({"Alone/Song_Miku.vmd": "body 200", "Alone/Song_Rin.vmd": "body 200", "Alone/Song (vocal Miku).wav": ""})
        self.assertEqual(self.music("Alone"), [("Song (vocal Miku).wav", None)] * 2)

    def test_a_word_inside_another_word_of_a_title_is_part_of_the_title(self):
        self.put({"instant.vmd": "body 200", "merchant.vmd": "body 90", "instant.wav": ""})
        self.assertEqual({title: song[3] for title, song in self.songs("instant.vmd", "merchant.vmd", "instant.wav").items()}, {"instant": "instant.wav", "merchant": None})

    def test_two_songs_of_one_length_keep_apart_when_each_has_its_own_music(self):
        self.put({"Pack/orange.vmd": "body 200", "Pack/orange.wav": "", "Pack/gift.vmd": "body 200", "Pack/gift.wav": ""})
        self.assertEqual(self.songs(), {"orange": ("orange.vmd", None, None, "orange.wav"), "gift": ("gift.vmd", None, None, "gift.wav")})

    def test_each_dancer_has_the_face_camera_and_start_of_her_own(self):
        self.put({"Trio/song_center[f-19].vmd": "body 200", "Trio/song_left[f4].vmd": "body 100", "Trio/center_lip.vmd": "face 200", "Trio/left_lip.vmd": "face 100",
                  "Trio/long.vmd": "camera 200", "Trio/short.vmd": "camera 100"})
        [song] = self.scan()["songs"]
        name = lambda kind, i: song[kind][i]["name"]
        self.assertEqual({b["label"]: (name("faces", m["face"]), name("cameras", m["camera"]), m["bgm_start_s"]) for b, m in zip(song["bodies"], song["suggested"]["media"])},
                         {"center": ("center_lip.vmd", "long.vmd", -.633), "left": ("left_lip.vmd", "short.vmd", .133)})

    def test_patterns_of_one_song_are_named_after_it(self):
        self.put({"Feel/Pattern 1/dance.vmd": "body 80", "Feel/Pattern 1/a.wav": "", "Feel/Pattern 2/dance.vmd": "body 110", "Feel/Pattern 2/b.wav": "",
                  "Other/x.vmd": "body 30"})
        self.assertEqual(set(self.songs()), {"Feel · Pattern 1", "Feel · Pattern 2", "Other"})

    def test_a_stage_beside_a_dance_is_suggested_and_neither_a_character_nor_a_prop_is_taken_for_one(self):
        self.put({"Song/dance.vmd": "body 200", "Song/Stage/hall.pmx": "stage floor.png", "Song/Stage/floor.png": "", "Song/girl.pmx": "person", "Song/mic.pmx": "prop",
                  "Song/broken.pmx": "truncated", "Song/readme.txt": ""})
        found = self.scan(); [song] = found["songs"]
        self.assertEqual(([s["name"] for s in song["stages"]], [m["stage"] for m in song["suggested"]["media"]]), (["hall.pmx", "mic.pmx"], [0]))
        self.assertEqual({i["name"]: i["reason"] for i in found["ignored"]}, {"girl.pmx": "not_motion", "broken.pmx": "bad_stage", "readme.txt": "not_motion"}, "a stage uses its pictures")
        self.put({"Song/sky.pmx": "stage"})
        self.assertIsNone(self.scan()["songs"][0]["suggested"]["media"][0]["stage"], "which of two is the user's to say")

    def test_a_stage_beside_several_songs_goes_to_the_one_its_name_speaks_of(self):
        self.put({"Pack/orange.vmd": "body 200", "Pack/orange.wav": "", "Pack/gift.vmd": "body 200", "Pack/gift.wav": "", "Pack/gift stage.pmx": "stage",
                  "Pack/Halls/orange stage.pmx": "stage"})
        self.assertEqual({song["title"]: song["stages"][song["suggested"]["media"][0]["stage"]] for song in self.scan()["songs"]},
                         {name: dict(path=str(self.root), model=model, name=model.split("/")[-1]) for name, model in (("orange", "Pack/Halls/orange stage.pmx"), ("gift", "Pack/gift stage.pmx"))})

    def test_an_archive_that_does_not_open_leaves_the_others(self):
        self.root.mkdir()
        with zipfile.ZipFile(self.root / "Gift.zip", "w") as archive: archive.writestr("gift.vmd", "body 100")
        self.put({"Orange/dance.vmd": "body 200", "broken.zip": "x", "old.rar": "x", "cut.vmd": "vmd_incomplete"})
        found = self.scan()
        self.assertEqual([s["title"] for s in found["songs"]], ["Gift", "Orange"])
        self.assertEqual({i["name"]: i["reason"] for i in found["ignored"]}, {"broken.zip": "bad_zip", "old.rar": "other_archive", "cut.vmd": "vmd_incomplete"})

    def test_a_single_file_that_does_not_read_says_why(self):
        self.put({"cut.vmd": "vmd_incomplete"})
        with self.assertRaises(Failure) as caught: self.scan("cut.vmd")
        self.assertEqual((caught.exception.reason, str(caught.exception)), ("vmd_incomplete", "cut.vmd"))
