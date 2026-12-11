"""Imported music decoded to the 48 kHz 16-bit stereo WAV prepare_music trims: AIFF read in Python, prepare_music on each kind
of source through this platform's decoder (macOS afconvert, Windows music-decode), and on Windows music-decode run itself."""
import math
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
import wave

AGENTD = Path(__file__).resolve().parents[1]
REPO = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(AGENTD), str(REPO / "characters/packaging"), str(REPO / "characters")]
from character_library import PackageError
from agentic_complex_build import import_vmd
from agentic_complex_build.import_vmd import aiff_to_wav, prepare_music

# tone-44k1-stereo.m4a is `afconvert -f m4af -d aac tone-44k1-stereo.flac` (iTunSMPB), tone-44k1-stereo.aac
# `afconvert -f adts -d aac tone-44k1-stereo.flac`, tone-44k1-stereo-nolame.mp3 tone-44k1-stereo.mp3 from byte 437 on, without
# its Info frame; tone-48k-mono.m4a has an edit list and no iTunSMPB.
FIXTURES = Path(__file__).resolve().parent / "fixtures/music"
NATIVE = REPO / "characters/agentic_complex_build/motion_import/native"
# 48 kHz frames of one codec frame: MP3's 1152 samples at 44.1 kHz, AAC's 1024 at 44.1 and 48 kHz.
MP3_BLOCK, AAC_BLOCK, AAC_48K_BLOCK = math.ceil(1152 * 48000 / 44100), math.ceil(1024 * 48000 / 44100), 1024
# `afconvert -f WAVE -d LEI16@48000 -c 2 <fixture> <out.wav>` on macOS: its frames and its first left sample over LOUD.
LOUD = 1000
AFCONVERT = {"tone-44k1-stereo.mp3": (48000, 5), "tone-44k1-stereo-nolame.mp3": (50155, 632),
             "tone-44k1-stereo.m4a": (48000, 4), "tone-48k-mono.m4a": (48000, 5), "tone-44k1-stereo.aac": (51269, 2303)}


def music_tool():
    """motion_tool's dev music-decode.exe, built with build_music.bat when it is not there yet."""
    import motion_tool
    tool = motion_tool.dev_music_tool(REPO / "characters")
    if not tool.is_file():
        tool.parent.mkdir(parents=True, exist_ok=True)
        built = subprocess.run(["cmd", "/d", "/c", "call", str(NATIVE / "build_music.bat"), str(tool)],
                               capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=600)
        if built.returncode: raise AssertionError("build_music.bat failed: " + built.stdout + built.stderr)
    return tool


def wav(path, channels, rate, seconds=1.0, frequencies=(440, 660)):
    """A 16-bit WAV of a sine per channel, frequencies[c] Hz on channel c."""
    frames = round(rate * seconds)
    samples = [round(8000 * math.sin(2 * math.pi * frequencies[c] * i / rate)) for i in range(frames) for c in range(channels)]
    with wave.open(str(path), "wb") as audio:
        audio.setparams((channels, 2, rate, 0, "NONE", "not compressed")); audio.writeframes(struct.pack("<%dh" % len(samples), *samples))
    return path


def extended(rate):
    """rate, a positive integer, as AIFF's 80-bit big-endian extended float."""
    shift = rate.bit_length() - 1
    return struct.pack(">HQ", 16383 + shift, rate << (63 - shift))


def aiff(path, samples, channels, rate, bits=16, compression=None):
    """An AIFF of samples (ints, interleaved), or with compression an AIFF-C; big-endian but for sowt."""
    width = (bits + 7) // 8
    if width == 3: sound = b"".join((s & 0xFFFFFF).to_bytes(3, "big") for s in samples)
    else: sound = struct.pack(("<" if compression == b"sowt" else ">") + {1: "b", 2: "h", 4: "i"}[width] * len(samples), *samples)
    comm = struct.pack(">hIh", channels, len(samples) // channels, bits) + extended(rate)
    # The compression's name, an empty Pascal string padded to even.
    if compression: comm += compression + bytes(2)
    chunks = b"COMM" + struct.pack(">I", len(comm)) + comm + b"SSND" + struct.pack(">I", 8 + len(sound)) + bytes(8) + sound
    if len(sound) % 2: chunks += bytes(1)
    path.write_bytes(b"FORM" + struct.pack(">I", 4 + len(chunks)) + (b"AIFC" if compression else b"AIFF") + chunks)
    return path


def read(path):
    """(channels, rate, sample width, frames, the left and right channel's samples) of a 16-bit stereo WAV."""
    with wave.open(str(path), "rb") as audio:
        params = audio.getnchannels(), audio.getframerate(), audio.getsampwidth(), audio.getnframes()
        data = audio.readframes(audio.getnframes())
    samples = struct.unpack("<%dh" % (len(data) // 2), data)
    return (*params, samples[0::2], samples[1::2])


def crossings(samples):
    """How often samples change sign, zeros left out: twice a sine's frequency per second."""
    signs = [s > 0 for s in samples if s]
    return sum(a != b for a, b in zip(signs, signs[1:]))


def onset(samples):
    """The index of the first sample over LOUD."""
    return next(i for i, s in enumerate(samples) if abs(s) > LOUD)


class CodecTrimTests(unittest.TestCase):
    """codec_trim: the source frames Media Foundation decodes before and past what afconvert gives."""
    def test_the_lame_header_the_itunsmpb_and_the_edit_list_give_the_delay_and_the_length(self):
        # The MP3's Info frame (1152, decoded as silence) and its LAME encoder delay 576; 44100 frames of 40 * 1152 left.
        self.assertEqual(import_vmd.codec_trim(FIXTURES / "tone-44k1-stereo.mp3"), (1152 + 576, 44100))
        self.assertEqual(import_vmd.codec_trim(FIXTURES / "tone-44k1-stereo.m4a"), (2112, 44100))
        self.assertEqual(import_vmd.codec_trim(FIXTURES / "tone-48k-mono.m4a"), (1024, 48000))

    def test_sources_without_a_header_frame_or_priming_afconvert_removes_are_left_whole(self):
        for name in ("tone-44k1-stereo-nolame.mp3", "tone-44k1-stereo.aac", "tone-44k1-stereo.flac"):
            with self.subTest(source=name): self.assertIsNone(import_vmd.codec_trim(FIXTURES / name))

    def test_aac_in_mp4_without_itunsmpb_or_edit_list_is_primed_2112_and_an_info_frame_without_lame_tag_is_skipped(self):
        with tempfile.TemporaryDirectory() as root:
            song = bytearray((FIXTURES / "tone-44k1-stereo.m4a").read_bytes())
            at = song.index(b"iTunSMPB"); song[at:at + 8] = b"iTunXXXX"
            (Path(root) / "plain.m4a").write_bytes(song)
            self.assertEqual(import_vmd.codec_trim(Path(root) / "plain.m4a"), (2112, None))
            song = bytearray((FIXTURES / "tone-44k1-stereo.mp3").read_bytes())
            at = song.index(b"Lavf"); song[at:at + 36] = bytes(36)
            (Path(root) / "info.mp3").write_bytes(song)
            self.assertEqual(import_vmd.codec_trim(Path(root) / "info.mp3"), (1152, 40 * 1152))

    @unittest.skipUnless(sys.platform == "darwin", "afconvert is macOS'")
    def test_afconvert_gives_the_frames_and_onsets_the_windows_decoder_is_held_to(self):
        with tempfile.TemporaryDirectory() as root:
            for name, expected in AFCONVERT.items():
                output = Path(root) / (name + ".wav")
                subprocess.run(["/usr/bin/afconvert", "-f", "WAVE", "-d", "LEI16@48000", "-c", "2", str(FIXTURES / name), str(output)], check=True)
                channels, rate, width, frames, left, right = read(output)
                with self.subTest(source=name): self.assertEqual((frames, onset(left)), expected)


class LongPathTests(unittest.TestCase):
    def test_music_decode_gets_a_library_path_without_the_long_path_prefix(self):
        """Media Foundation reads \\\\?\\D:\\ as a network path; the library root carries that prefix on Windows."""
        from infra.platform import windows_plain_path
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(import_vmd.sys, "platform", "win32"), \
                mock.patch.object(import_vmd, "plain_path", windows_plain_path), \
                mock.patch.object(import_vmd, "codec_trim", lambda source: None), \
                mock.patch.dict(os.environ, AAC_MUSIC_TOOL=sys.executable):
            argv = import_vmd.decoder(Path("\\\\?\\D:\\library\\a.wav"), Path("\\\\?\\D:\\tmp\\decoded.wav"), tmp)
        self.assertEqual(argv[1:], ["D:\\library\\a.wav", "D:\\tmp\\decoded.wav"])


class AiffTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def converted(self, *args, **options):
        target = aiff_to_wav(aiff(self.root / "in.aiff", *args, **options), self.root / "out.wav")
        with wave.open(str(target), "rb") as audio:
            return (audio.getnchannels(), audio.getframerate(), audio.getsampwidth()), audio.readframes(audio.getnframes())

    def test_a_16_bit_aiff_becomes_a_wav_of_the_same_samples(self):
        samples = [0, 1, -1, 32767, -32768, 1234]
        for rate in (44100, 48000, 22050, 11025):
            self.assertEqual(self.converted(samples, 1, rate), ((1, rate, 2), struct.pack("<6h", *samples)))
        self.assertEqual(self.converted(samples, 2, 44100), ((2, 44100, 2), struct.pack("<6h", *samples)))

    def test_8_and_24_bit_samples_and_little_endian_aiff_c_keep_their_values(self):
        self.assertEqual(self.converted([-128, -1, 0, 127, 5], 1, 8000, bits=8), ((1, 8000, 1), bytes([0, 127, 128, 255, 133])))
        samples = [0, 1, -1, 8388607, -8388608, 70000]
        self.assertEqual(self.converted(samples, 2, 48000, bits=24),
                         ((2, 48000, 3), b"".join((s & 0xFFFFFF).to_bytes(3, "little") for s in samples)))
        for compression in (b"NONE", b"sowt"):
            self.assertEqual(self.converted([3, -3, 300, -300], 2, 44100, compression=compression),
                             ((2, 44100, 2), struct.pack("<4h", 3, -3, 300, -300)))

    def test_compressed_aiff_c_and_files_that_are_no_aiff_are_refused(self):
        for compression in (b"fl32", b"ima4", b"ulaw"):
            with self.assertRaisesRegex(PackageError, "^bgm_unsupported_format: compressed AIFF-C " + compression.decode()):
                aiff_to_wav(aiff(self.root / "in.aiff", [0, 0], 1, 44100, compression=compression), self.root / "out.wav")
        self.assertFalse((self.root / "out.wav").exists())
        (self.root / "riff.aiff").write_bytes(wav(self.root / "riff.wav", 1, 8000, .01).read_bytes())
        with self.assertRaisesRegex(PackageError, "^bgm_unsupported_format: no AIFF header$"):
            aiff_to_wav(self.root / "riff.aiff", self.root / "out.wav")
        short = aiff(self.root / "short.aiff", [1, 2, 3, 4], 1, 8000)
        short.write_bytes(short.read_bytes()[:-2])
        with self.assertRaisesRegex(PackageError, "^bgm_unsupported_format: AIFF sound data shorter than COMM says$"):
            aiff_to_wav(short, self.root / "out.wav")


class PrepareMusicTests(unittest.TestCase):
    """Each kind of source through this platform's decoder, cut to half a second from 0.25 s: 48 kHz 16-bit stereo, the
    left channel's 440 Hz and the right's 660 Hz (both 440 Hz for a mono source)."""
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        if sys.platform == "win32":
            patch = mock.patch.dict(os.environ, AAC_MUSIC_TOOL=str(music_tool())); patch.start(); self.addCleanup(patch.stop)

    def check(self, source, mono=False):
        output = self.root / (source.name + ".out.wav")
        report = prepare_music(source, output, .25, .5)
        self.assertEqual((report["frames"], report["padded_frames"], report["sample_rate"]), (24000, 0, 48000))
        channels, rate, width, frames, left, right = read(output)
        self.assertEqual((channels, rate, width, frames), (2, 48000, 2, 24000))
        self.assertAlmostEqual(crossings(left), 440, delta=8)
        if mono: self.assertEqual(left, right)
        else: self.assertAlmostEqual(crossings(right), 660, delta=8)

    def test_wav_at_48_and_44_1_khz_stereo_and_mono(self):
        self.check(wav(self.root / "stereo-48k.wav", 2, 48000))
        self.check(wav(self.root / "stereo-44k1.wav", 2, 44100))
        self.check(wav(self.root / "mono-44k1.wav", 1, 44100), mono=True)

    def test_mp3_m4a_and_flac(self):
        self.check(FIXTURES / "tone-44k1-stereo.mp3")
        self.check(FIXTURES / "tone-48k-mono.m4a", mono=True)
        self.check(FIXTURES / "tone-44k1-stereo.flac")

    def test_aiff(self):
        frames = 44100
        samples = [round(8000 * math.sin(2 * math.pi * f * i / 44100)) for i in range(frames) for f in (440, 660)]
        for suffix in (".aiff", ".aif"):
            self.check(aiff(self.root / ("tone" + suffix), samples, 2, 44100))


@unittest.skipUnless(sys.platform == "win32", "music-decode is Windows' decoder; macOS decodes with afconvert")
class MusicDecodeToolTests(unittest.TestCase):
    """music-decode.exe itself: the source as 48 kHz 16-bit stereo, as long as the source within one codec frame, the frames
    decoder's trim names left out."""
    @classmethod
    def setUpClass(cls): cls.tool = music_tool()

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def decode(self, source, *trim):
        output = self.root / (source.name + ".out.wav")
        run = subprocess.run([str(self.tool), str(source), str(output), *trim], capture_output=True, text=True, encoding="utf-8", timeout=120)
        self.assertEqual(run.returncode, 0, run.stderr)
        channels, rate, width, frames, left, right = read(output)
        self.assertEqual((channels, rate, width), (2, 48000, 2))
        return frames, left, right

    def test_lossless_sources_keep_their_length(self):
        for source, mono in ((wav(self.root / "stereo-48k.wav", 2, 48000), False), (wav(self.root / "stereo-44k1.wav", 2, 44100), False),
                             (wav(self.root / "mono-44k1.wav", 1, 44100), True), (wav(self.root / "mono-22k05.wav", 1, 22050), True),
                             (FIXTURES / "tone-44k1-stereo.flac", False)):
            with self.subTest(source=source.name):
                frames, left, right = self.decode(source)
                self.assertAlmostEqual(frames, 48000, delta=2)
                self.assertAlmostEqual(crossings(left), 880, delta=8)
                if mono: self.assertEqual(left, right)
                else: self.assertAlmostEqual(crossings(right), 1320, delta=8)

    def test_mp3_m4a_and_aac_start_and_end_where_afconvert_has_them(self):
        """With decoder's trim of the encoder delay and padding: as long as afconvert's within one codec frame, the tone's
        first loud sample within 1 ms of afconvert's."""
        for name, block, mono in (("tone-44k1-stereo.mp3", MP3_BLOCK, False), ("tone-44k1-stereo-nolame.mp3", MP3_BLOCK, False),
                                  ("tone-44k1-stereo.m4a", AAC_BLOCK, False), ("tone-48k-mono.m4a", AAC_48K_BLOCK, True),
                                  ("tone-44k1-stereo.aac", AAC_BLOCK, False)):
            with self.subTest(source=name), mock.patch.dict(os.environ, AAC_MUSIC_TOOL=str(self.tool)):
                frames, left, right = self.decode(FIXTURES / name, *import_vmd.decoder(FIXTURES / name, self.root / "unused.wav", self.root)[3:])
                expected_frames, expected_onset = AFCONVERT[name]
                self.assertAlmostEqual(frames, expected_frames, delta=block)
                self.assertAlmostEqual(onset(left), expected_onset, delta=48)
                if mono: self.assertEqual(left, right)
                else: self.assertAlmostEqual(crossings(right[4800:43200]), 1056, delta=8)

    def test_a_file_that_is_no_audio_fails_with_its_reason_and_leaves_no_output(self):
        notes = self.root / "notes.mp3"; notes.write_text("no music here", encoding="utf-8")
        output = self.root / "out.wav"
        run = subprocess.run([str(self.tool), str(notes), str(output)], capture_output=True, text=True, encoding="utf-8", timeout=120)
        self.assertEqual(run.returncode, 2)
        self.assertRegex(run.stderr.strip().splitlines()[-1], "^music-decode: cannot open the file as audio")
        self.assertFalse(output.exists())
        for args in ([], [str(notes), str(output), "12x"]):
            run = subprocess.run([str(self.tool), *args], capture_output=True, text=True, encoding="utf-8", timeout=120)
            self.assertEqual((run.returncode, run.stderr.strip()), (1, "usage: music-decode <source> <out.wav> [<skip> [<keep>]]"))

    def test_paths_with_spaces_and_non_ascii_characters(self):
        folder = self.root / "音乐 folder"; folder.mkdir()
        source = shutil.copyfile(FIXTURES / "tone-48k-mono.m4a", folder / "曲 1.m4a")
        self.assertGreaterEqual(self.decode(source)[0], 48000)


if __name__ == "__main__": unittest.main()
