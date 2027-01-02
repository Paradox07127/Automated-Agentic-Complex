"""motion.mmd_songs sorts what a user picked into songs; `read` tells what each file holds in place of a VMD reader."""
from pathlib import Path
import sys
import struct
import tempfile
import unittest
from unittest import mock
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from motion import lyrics, mmd_songs
from motion.zip_import import Failure


def read(path):
    """A file's text is `<kind> <seconds>`, `both` a body with a camera, or the reason it does not read."""
    kind, _, seconds = path.read_text(encoding="utf-8").partition(" ")
    if not seconds: raise ValueError(kind + ": detail")
    frames = round(float(seconds) * 30)
    return dict(bones=100 * (kind in ("body", "both")), cameras=kind in ("camera", "both"), morphs=kind == "face", lights=5 * (kind == "light"), gaze=False, prop=False, model="", frames=frames,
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
            with self.subTest(files):
                self.root = Path(tempfile.mkdtemp(dir=self.temp.name))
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
            with self.subTest(bodies=bodies, vocals=vocals):
                self.root = Path(tempfile.mkdtemp(dir=self.temp.name))
                self.put({**{f"Duo/{name}.vmd": "body 200" for name in bodies}, **{f"Duo/{name}.wav": "" for name in (*vocals, "inst")}})
                self.assertEqual(self.music("Duo"), [("inst.wav", None if i is None else vocals[i] + ".wav") for i in chosen])
        self.put({"Alone/Song_Miku.vmd": "body 200", "Alone/Song_Rin.vmd": "body 200", "Alone/Song (vocal Miku).wav": ""})
        self.assertEqual(self.music("Alone"), [("Song (vocal Miku).wav", None)] * 2)

    def test_a_word_inside_another_word_of_a_title_is_part_of_the_title(self):
        self.put({"instant.vmd": "body 200", "merchant.vmd": "body 90", "instant.wav": ""})
        self.assertEqual({title: song[3] for title, song in self.songs("instant.vmd", "merchant.vmd", "instant.wav").items()}, {"instant": "instant.wav", "merchant": None})

    def test_a_song_named_like_a_kind_of_track_has_the_music_of_its_name(self):
        self.put({"Karaoke.vmd": "body 100", "Karaoke.wav": "", "Rain.vmd": "body 90", "Rain.wav": ""})
        picked = [self.root / name for name in ("Karaoke.vmd", "Karaoke.wav", "Rain.vmd", "Rain.wav")]
        self.assertEqual(self.songs(*picked), {"Karaoke": ("Karaoke.vmd", None, None, "Karaoke.wav"), "Rain": ("Rain.vmd", None, None, "Rain.wav")})

    def test_a_camera_of_another_song_is_not_suggested(self):
        self.put({"North.vmd": "body 100", "North camera.vmd": "camera 100", "South.vmd": "body 100.5"})
        picked = [self.root / name for name in ("North.vmd", "North camera.vmd", "South.vmd")]
        self.assertEqual(self.songs(*picked), {"North": ("North.vmd", "North camera.vmd", None, None), "South": ("South.vmd", None, None, None)})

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

    def test_the_fonts_an_effect_file_names_are_no_unused_files(self):
        self.put({"Song/a.vmd": "body 60", "Song/fx.ass": "Dialogue: 0,0:00:01.00,0:00:02.00,,,0,0,0,,{\\fnMine}a"})
        for name in ("Mine", "Other"): (self.root / "Song" / (name + ".ttf")).write_bytes(font_file({1: name}))
        self.assertEqual([item["name"] for item in self.scan()["ignored"]], ["Other.ttf"])

    def test_the_lyrics_beside_a_dance_are_suggested_when_they_are_the_only_ones_or_have_its_name(self):
        line = "[00:01.00]a"
        def suggested(*names):
            return {song["title"]: None if at is None else song["lyrics"][at]["name"] for song in self.scan(*names)["songs"] for at in [song["suggested"]["media"][0]["lyrics"]]}
        self.put({"Song/dance.vmd": "body 200", "Song/orange.wav": "", "Song/words.lrc": line, "Song/plain.srt": "no times"})
        self.assertEqual(suggested("Song"), {"Song": "words.lrc"}, "the only one that reads")
        self.assertEqual(self.scan("Song")["ignored"], [dict(name="plain.srt", reason="bad_lyrics")])
        self.put({"Song/other.lrc": line}); self.assertEqual(suggested("Song"), {"Song": None}, "which of two is the user's to say")
        self.put({"Song/orange_romaji.lrc": line}); self.assertEqual(suggested("Song"), {"Song": "orange_romaji.lrc"}, "of the music's name")
        self.put({"Song/orange.lrc": line}); self.assertEqual(suggested("Song"), {"Song": "orange.lrc"}, "the very name")
        self.put({"Pack/gift.vmd": "body 90", "Pack/gift.wav": "", "Pack/motion2.vmd": "body 60", "Pack/moon.vmd": "body 70", "Pack/moon.mp3": "", "Pack/gift lyrics.ass": "Dialogue: 0,0:00:01.00,0:00:02.00,,,0,0,0,,a"})
        self.assertEqual(suggested("Pack"), {"gift": "gift lyrics.ass", "motion2": None, "moon": None}, "of several songs, the one it speaks of")

    def test_a_file_of_a_known_kind_that_no_dance_can_use_says_which(self):
        self.put({"Song/dance.vmd": "body 200", "Song/light.vmd": "light 200", "Song/pose.vmd": "none 1", "Song/miku.pmd": "x", "Song/hall.X": "x", "Song/song.ogg": "x"})
        self.assertEqual({i["name"]: i["reason"] for i in self.scan()["ignored"]}, {"light.vmd": "light", "pose.vmd": "no_keys", "miku.pmd": "pmd", "hall.X": "x_file", "song.ogg": "ogg"})
        for name, reason in (("light.vmd", "light"), ("song.ogg", "ogg")):
            with self.assertRaises(Failure) as caught: self.scan("Song/" + name)
            self.assertEqual(caught.exception.reason, reason, "picked alone, the import says so itself")

    def test_an_archive_that_does_not_open_leaves_the_others(self):
        self.root.mkdir()
        with zipfile.ZipFile(self.root / "Gift.zip", "w") as archive: archive.writestr("gift.vmd", "body 100")
        self.put({"Orange/dance.vmd": "body 200", "broken.zip": "x", "old.rar": "x", "cut.vmd": "vmd_incomplete"})
        found = self.scan()
        self.assertEqual([s["title"] for s in found["songs"]], ["Gift", "Orange"])
        self.assertEqual({i["name"]: i["reason"] for i in found["ignored"]}, {"broken.zip": "bad_zip", "old.rar": "other_archive", "cut.vmd": "vmd_incomplete"})

    def test_archives_inside_an_archive_share_its_limit(self):
        self.root.mkdir()
        def packed(name, body):
            with zipfile.ZipFile(self.root / name, "w") as archive: archive.writestr(name[:-4] + ".vmd", body)
            return self.root / name
        inner = [packed("one.zip", "body 100".ljust(600)), packed("two.zip", "body 200".ljust(600))]
        with zipfile.ZipFile(self.root / "all.zip", "w") as archive:
            for path in inner: archive.write(path, path.name)
        room = sum(path.stat().st_size for path in inner) + 700
        with mock.patch("motion.mmd_songs.MAX_BYTES", room): found = self.scan("all.zip")
        self.assertEqual((len(found["songs"]), found["ignored"]), (1, [dict(name="two.zip", reason="bad_zip")]))

    def test_archives_with_the_same_name_stay_separate_songs(self):
        for folder, body, audio in (("Flowers", ("flowers.vmd", "body 100"), "flowers.wav"), ("Walking", ("walking.vmd", "body 200"), "walking.wav")):
            (self.root / folder).mkdir(parents=True)
            with zipfile.ZipFile(self.root / folder / "a.zip", "w") as archive:
                archive.writestr(*body); archive.writestr(audio, "")
        found = self.scan("Flowers/a.zip", "Walking/a.zip")
        self.assertEqual(sorted((s["title"], [b["name"] for b in s["bodies"]], [a["name"] for a in s["audio"]]) for s in found["songs"]),
                         [("a", ["flowers.vmd"], ["flowers.wav"]), ("a", ["walking.vmd"], ["walking.wav"])])

    def test_a_single_file_that_does_not_read_says_why(self):
        self.put({"cut.vmd": "vmd_incomplete"})
        with self.assertRaises(Failure) as caught: self.scan("cut.vmd")
        self.assertEqual((caught.exception.reason, str(caught.exception)), ("vmd_incomplete", "cut.vmd"))


def font_file(*faces):
    """A font file of nothing but the names of its faces: {name id, or (1, name id) for one only a Mac reads: name}; of several, a collection."""
    data = b"ttcf\0\1\0\0" + struct.pack(">%dI" % (len(faces) + 1), len(faces), *([0] * len(faces))) if len(faces) > 1 else b""
    starts = []
    for face in faces:
        starts.append(len(data)); keys = [key if isinstance(key, tuple) else (3, key) for key in face]
        words = [name.encode("mac_roman" if system == 1 else "utf-16-be") for (system, _), name in zip(keys, face.values())]
        rows = b"".join(struct.pack(">6H", system, 1, 0, what, len(word), sum(map(len, words[:i]))) for i, ((system, what), word) in enumerate(zip(keys, words)))
        table = struct.pack(">3H", 0, len(face), 6 + len(rows)) + rows + b"".join(words)
        data += b"\0\1\0\0" + struct.pack(">4H", 1, 0, 0, 0) + struct.pack(">4s3I", b"name", 0, len(data) + 28, len(table)) + table
    return data[:12] + struct.pack(">%dI" % len(starts), *starts) + data[12 + 4 * len(starts):] if len(faces) > 1 else data


class LyricsTests(unittest.TestCase):
    """motion.lyrics reads a file as the lines the pages show."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)

    def read(self, suffix, text, encoding="utf-8"):
        path = Path(self.temp.name) / ("song" + suffix); path.write_bytes(text.encode(encoding))
        return lyrics.read(path)

    def test_a_plain_file_has_lines_that_last_until_the_next_and_a_translation_under_its_original(self):
        found = self.read(".lrc", "[ti:Song]\r\n[offset:+500]\r\n[00:03.50][01:03.500]歌う\r\n[00:05]\r\n[00:08.5]end\r\n[00:03.50]sing\r\nno time\r\n")
        self.assertEqual([(line["from"], line["to"], [row["text"] for row in line["rows"]]) for line in found],
                         [(3, 4.5, ["歌う", "sing"]), (8, 63, ["end"]), (63, None, ["歌う"])])
        self.assertFalse(any("words" in row for line in found for row in line["rows"]))

    def test_the_words_of_an_enhanced_file_have_their_times_also_where_the_line_comes_again(self):
        first, again, last = self.read(".lrc", "[00:10.00][01:10.00]<00:10.00>Hel<00:10.50>lo <00:11.00>you<00:11.40>\n[00:12.00]\n[02:00.00]<02:00.00>a <02:00.50>b")
        self.assertEqual(first["rows"], [dict(text="Hello you", words=[[10, 10.5, "Hel"], [10.5, 11, "lo "], [11, 11.4, "you"]])])
        self.assertEqual((again["from"], again["rows"][0]["words"][1]), (70, [70.5, 71, "lo "]))
        self.assertEqual(last["rows"][0]["words"][-1], [120.5, 121.5, "b"], "nothing says when the last word ends")

    def test_subtitles_give_their_times_and_text_without_markup(self):
        self.assertEqual(self.read(".srt", "1\n00:00:01,500 --> 00:00:02,000\n<i>one</i>\n{\\an8}uno\n\n2\n00:01:00,000 --> 00:01:01,000 X1:0\n1 < 2\n"),
                         [{"from": 1.5, "to": 2, "rows": [dict(text="one"), dict(text="uno")]}, {"from": 60, "to": 61, "rows": [dict(text="1 < 2")]}])

    def test_subtitles_that_overlap_stay_apart_but_a_translation_a_moment_late_joins_its_original(self):
        found = self.read(".srt", "\n".join("1\n00:00:0%s --> 00:00:0%s\n%s\n" % line for line in (("1,00", "5,00", "one"), ("4,00", "8,05", "two"), ("4,02", "8,00", "zwei"), ("8,00", "9,00", "three"), ("9,00", "9,04", "four"), ("9,04", "9,90", "five"))))
        self.assertEqual([(line["from"], line["to"], [row["text"] for row in line["rows"]]) for line in found],
                         [(1, 5, ["one"]), (4, 8, ["two", "zwei"]), (8, 9, ["three"]), (9, 9.04, ["four"]), (9.04, 9.9, ["five"])])

    def test_styled_subtitles_stay_as_they_are_and_name_the_fonts_their_words_are_in(self):
        text = "\n".join(["[V4+ Styles]", "Format: Name, Fontname, Fontsize", "Style: Default,Plain Sans,20", "Style: Sung,@Song Mincho,40", "Style: Shape,Nobody Draws,9", "Style: Unused,Never,9", "Style: Mixed,Mixed Sans,9", "Style: Turned,Turn Gothic,9",
            "[Events]", "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text", *("Dialogue: 0,0:00:01.00,0:00:02.00,%s,,0,0,0,fx,%s" % line for line in (
                ("Sung", "{\\k50\\move(1,2,3,4)}あ, {\\rTurned\\t(\\fnInline Hand)}い"), ("Gone", "a"), ("Shape", "{\\p1}m 0 0 l 9 9{\\p0}"), ("Mixed", "{\\fnA Shape\\p1}m 0 0{\\p0\\fnAfter It}う")))])
        self.assertEqual(self.read(".ass", text, "utf-16"), text)
        self.assertEqual(lyrics.script_fonts(text), {"song mincho": "Song Mincho", "turn gothic": "Turn Gothic", "inline hand": "Inline Hand", "plain sans": "Plain Sans", "mixed sans": "Mixed Sans", "after it": "After It"})

    def test_the_fonts_a_file_names_are_found_by_any_of_their_names_beside_it(self):
        root = Path(self.temp.name)
        for name, faces in {"pack/ass/a.TTF": [{1: "Song Mincho"}], "pack/Fonts/b.ttc": [{1: "Other"}, {4: "Turn Gothic Bold", 6: "TurnGothic-Bold"}], "pack/ass/faces/c.otf": [{1: "Unasked"}], "pack/video/d.ttf": [{1: "Far"}]}.items():
            (root / name).parent.mkdir(parents=True, exist_ok=True); (root / name).write_bytes(font_file(*faces))
        (root / "pack/ass/cut.ttf").write_bytes(font_file({1: "Song Mincho"})[:40])
        names = {name.casefold(): name for name in ("Song Mincho", "TurnGothic-Bold", "Far")}
        self.assertCountEqual([path.name for path in lyrics.font_files(names, lyrics.beside(root / "pack/ass/x.ass"))], ["b.ttc", "a.TTF"])
        self.assertEqual(names, {"far": "Far"}, "nobody has it")

    def test_a_font_goes_by_the_names_the_drawer_reads(self):
        path = Path(self.temp.name) / "a.ttf"
        for face, names in (({(1, 1): "Mac Family", 1: "Family W3", 4: "Full"}, {"family w3", "full"}), ({(1, 1): "Mac Family"}, {"mac family"})):
            path.write_bytes(font_file(face)); self.assertEqual(lyrics.font_names(path), names)

    def test_a_file_reads_in_the_encoding_it_was_written_in(self):
        for text, encodings in (("夜に駆ける 沈むように", ("utf-8", "utf-8-sig", "utf-16", "utf-16-le", "utf-16-be", "shift_jis", "gb18030")),
                                ("月亮代表我的心，轻轻的一个吻", ("utf-8", "utf-8-sig", "utf-16", "utf-16-le", "utf-16-be", "gb18030"))):
            for encoding in encodings:
                with self.subTest(text=text, encoding=encoding):
                    self.assertEqual(self.read(".lrc", "[00:01.00]%s\n[00:02.00]%s" % (text, text), encoding)[0]["rows"], [dict(text=text)])

    def test_a_short_file_reads_in_the_encoding_it_was_written_in(self):
        for encoding, texts in (("gb18030", ("谢谢", "我爱你", "你好", "谢谢 baby")), ("shift_jis", ("ﾃｽﾄ", "さ ﾗﾗﾗ", "はい", "愛")), ("utf-8", ("谢谢", "ﾃｽﾄ", "corazón", "спасибо", "ok"))):
            for text in texts:
                with self.subTest(text=text, encoding=encoding):
                    self.assertEqual(self.read(".lrc", "[00:01.00]%s\n[00:02.00]%s" % (text, text), encoding)[0]["rows"], [dict(text=text)])

    def test_a_time_of_zero_is_a_time(self):
        first, _ = self.read(".lrc", "[offset:+1000]\n[00:00.50]<00:00.50>a<00:01.00>b\n[00:01.00]c")
        self.assertEqual((first["to"], first["rows"][0]["words"]), (0, [[-.5, 0, "a"], [0, 0, "b"]]))
        found = self.read(".srt", "1\n00:00:00,000 --> 00:00:00,000\none\n\n2\n00:00:00,050 --> 00:00:01,000\ntwo\n")
        self.assertEqual([(line["from"], line["to"]) for line in found], [(0, 0), (.05, 1)])

    def test_lines_a_tenth_apart_stay_apart_wherever_they_are(self):
        for start in (1.1, 3.1, 60.1):
            text = "".join("[00:%05.2f]%s\n" % (at, said) for at, said in ((start, "one"), (start + .1, "two")))
            self.assertEqual([line["rows"][0]["text"] for line in self.read(".lrc", text)], ["one", "two"], start)

    def test_a_file_without_a_timed_line_is_none(self):
        for suffix in lyrics.FILES:
            for text in ("", "words without times", "[ti:x]\n[00:01.00]\n", "Dialogue: 0,soon,later,,,0,0,0,,a"):
                with self.subTest(suffix=suffix), self.assertRaisesRegex(ValueError, "^bad_lyrics"): self.read(suffix, text)
