"""Imported music as prepare_music cuts it, through this platform's decoder (macOS afconvert, Windows music-decode)."""
import math
from pathlib import Path
import struct
import sys
import tempfile
import unittest
import wave

AGENTD = Path(__file__).resolve().parents[1]
REPO = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(AGENTD), str(REPO / "characters/packaging"), str(REPO / "characters")]
from agentic_complex_build.import_vmd import prepare_music

FIXTURES = Path(__file__).resolve().parent / "fixtures/music"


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

    def test_an_m4a_of_several_edits_plays_each_where_its_list_says(self):
        """Silence, the tone from its half and the tone from its start: 0.1, 0.2 and 0.1 s."""
        data = bytearray((FIXTURES / "tone-48k-mono.m4a").read_bytes())
        boxes = {}
        def walk(at, end):
            while at + 8 <= end:
                size, kind = struct.unpack(">I4s", data[at:at + 8]); boxes.setdefault(kind, (at, size))
                if kind in (b"moov", b"trak", b"mdia"): walk(at + 8, at + size)
                at += size
        walk(0, len(data))
        movie = struct.unpack(">I", data[boxes[b"mvhd"][0] + 20:][:4])[0]; rate = struct.unpack(">I", data[boxes[b"mdhd"][0] + 20:][:4])[0]
        rows = b"".join(struct.pack(">IiI", round(seconds * movie), -1 if start is None else 1024 + round(start * rate), 0x10000)
                        for seconds, start in ((.1, None), (.2, .5), (.1, 0)))
        edits = struct.pack(">I4sI4sII", 24 + len(rows), b"edts", 16 + len(rows), b"elst", 0, 3) + rows
        old = boxes.get(b"edts"); at, was = old or (sum(boxes[b"tkhd"]), 0)
        grown = len(edits) - was
        self.assertGreater(at, boxes[b"mdat"][0], "the sound's place does not move")
        data[at:at + was] = edits
        for box in (b"trak", b"moov"):
            start, size = boxes[box]; data[start:start + 4] = struct.pack(">I", size + grown)
        source = self.root / "edits.m4a"; source.write_bytes(data)
        prepare_music(source, self.root / "out.wav", 0, .5)
        left = read(self.root / "out.wav")[4]
        self.assertLess(max(map(abs, left[:4700])), 50); self.assertLess(max(map(abs, left[19300:])), 50)
        self.assertAlmostEqual(crossings(left[4800:14400]), 176, delta=4); self.assertAlmostEqual(crossings(left[14400:19200]), 88, delta=4)

    def test_aiff(self):
        frames = 44100
        samples = [round(8000 * math.sin(2 * math.pi * f * i / 44100)) for i in range(frames) for f in (440, 660)]
        for suffix in (".aiff", ".aif"):
            self.check(aiff(self.root / ("tone" + suffix), samples, 2, 44100))
