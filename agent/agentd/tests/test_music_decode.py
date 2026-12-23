"""Imported music as prepare_music cuts it, through this platform's decoder (macOS afconvert, Windows music-decode)."""
import math
import os
from pathlib import Path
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
from agentic_complex_build.import_vmd import prepare_music

FIXTURES = Path(__file__).resolve().parent / "fixtures/music"
NATIVE = REPO / "characters/agentic_complex_build/motion_import/native"


def music_tool():
    """motion_tool's dev music-decode.exe, built with build_music.bat when it is not there yet."""
    import motion_tool
    tool = motion_tool.dev_tool(REPO / "characters", motion_tool.MUSIC_BUILD)
    if not tool.is_file():
        tool.parent.mkdir(parents=True, exist_ok=True)
        built = subprocess.run(["cmd", "/d", "/c", "call", str(NATIVE / "build_music.bat"), str(tool)],
                               capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=600)
        if built.returncode: raise AssertionError("build_music.bat failed: " + built.stdout + built.stderr)
    return tool


def extended(rate):
    """rate, a positive integer, as AIFF's 80-bit big-endian extended float."""
    shift = rate.bit_length() - 1
    return struct.pack(">HQ", 16383 + shift, rate << (63 - shift))


def aiff(path, samples, channels, rate):
    """A 16-bit AIFF of samples (ints, interleaved)."""
    sound = struct.pack(">%dh" % len(samples), *samples)
    comm = struct.pack(">hIh", channels, len(samples) // channels, 16) + extended(rate)
    chunks = b"COMM" + struct.pack(">I", len(comm)) + comm + b"SSND" + struct.pack(">I", 8 + len(sound)) + bytes(8) + sound
    path.write_bytes(b"FORM" + struct.pack(">I", 4 + len(chunks)) + b"AIFF" + chunks)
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

    def test_mp3_m4a_and_flac(self):
        self.check(FIXTURES / "tone-44k1-stereo.mp3")
        self.check(FIXTURES / "tone-48k-mono.m4a", mono=True)
        self.check(FIXTURES / "tone-44k1-stereo.flac")

    def test_aiff(self):
        frames = 44100
        samples = [round(8000 * math.sin(2 * math.pi * f * i / 44100)) for i in range(frames) for f in (440, 660)]
        for suffix in (".aiff", ".aif"):
            self.check(aiff(self.root / ("tone" + suffix), samples, 2, 44100))


if __name__ == "__main__": unittest.main()
