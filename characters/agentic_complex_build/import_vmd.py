"""A VMD baked onto a character's native rig, and an imported motion's clips written into her overlay stage."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path, PurePosixPath
import contextlib
import itertools
import math
import os
import struct
import subprocess
import sys
import tempfile
import wave

from character import pack_rows
from character_library import container, need, read_json, relative, write_json
from infra.platform import plain_path
from . import native_library
from .common import clip_name
from .stance import stances
from .motion_import.edit import write_document
from .motion_import.take import FPS, MAX_SECONDS
from .motion_graph import FILE as GRAPH,pack_graph,write_graph

MAX_MUSIC_BYTES = 256 * 1024**2
MAX_ELST_ENTRIES = 4096
MAX_FRAME = 54000


def _vmd_sections(path):
    """(data, spans, whole) of a VMD 0002: the (offset of its count, count) of each section that is whole, bounds-checked before
    anything allocates arrays. Lights, shadows and IK switches that do not read, or bytes after them, end data there: whole is False."""
    path = Path(path); need(path.is_file(), 'bad_vmd: no file'); need(path.stat().st_size <= 64 * 1024**2, 'bad_vmd: over 64 MiB')
    data = path.read_bytes()
    need(not data.startswith(b'Vocaloid Motion Data file'), 'vmd_old: VMD version 1')
    need(data.startswith(b'Vocaloid Motion Data 0002'), 'bad_vmd: no VMD header')
    need(len(data) >= 54, 'vmd_incomplete: header')
    cursor, spans = 50, []
    def section(width):
        need(cursor + 4 <= len(data), 'no count')
        count, end = struct.unpack_from('<I', data, cursor)[0], cursor + 4
        need(count <= 1000000 and count <= (len(data)-end)//width, 'count %d' % count)
        if width == 9 and len(spans) == 5:  # the IK switches vary in length
            for _ in range(count):
                need(end + 9 <= len(data), 'cut')
                bones = struct.unpack_from('<I', data, end+5)[0]; end += 9
                need(bones <= 4096 and bones <= (len(data)-end)//21, 'cut')
                end += bones * 21
        else: end += count * width
        spans.append((cursor, count))
        return end
    for name, width in (('bones', 111), ('morphs', 23), ('camera', 61), ('lights', 28), ('shadows', 9), ('ik', 9)):
        if cursor == len(data): return data, spans, True
        try: cursor = section(width)
        except ValueError as error:
            if len(spans) < 3: raise ValueError(f'vmd_incomplete: {name}: {error}') from error
            return data[:cursor], spans, False
    return data[:cursor], spans, cursor == len(data)


def vmd_info(path):
    """What a VMD holds, read without its poses: the scan of a folder of dances reads hundreds. bones: the keys of its bones but the
    eyes, which a face file moves too, 0 when none is a dancer's; gaze: whether it moves those; prop: it moves a thing, with neither a
    dancer's bones nor two of a face's morphs (an umbrella has a 閉じる too)."""
    import numpy as np
    from .mmd.io import decode_name, wide_key
    from .mmd.morph import EYES, load_slots, morph_key
    from .mmd.reference import dancer_keys
    data, spans, _ = _vmd_sections(path)
    def column(section, width, kind, at):
        offset, count = spans[section] if section < len(spans) else (0, 0)
        return np.ndarray((count,), kind, data, offset + 4 + at, (width,)) if count else np.empty(0, kind)
    bones, morphs, cameras = column(0, 111, '<u4', 15), column(1, 23, '<u4', 15), column(2, 61, '<u4', 0)
    need(np.isfinite(column(1, 23, '<f4', 19)).all(), 'bad_vmd: morph weight')
    names = column(0, 111, 'S15', 0)
    found = np.unique(names)
    eyes = int(np.isin(names, [n for n in found if decode_name(n) in EYES]).sum())
    dancer = any(wide_key(decode_name(n)) in dancer_keys() for n in found)
    faces = {morph_key(decode_name(n)) for n in np.unique(column(1, 23, 'S15', 0))}
    last = lambda *columns: max((int(c.max()) for c in columns if len(c)), default=0)
    return dict(bones=len(bones) - eyes if dancer else 0, gaze=eyes > 0, cameras=len(cameras), morphs=len(faces), lights=len(column(3, 28, '<u4', 0)),
                prop=len(bones) > eyes and not dancer and len(load_slots().keys() & faces) < 2,
                model=decode_name(data[30:50]), frames=last(bones, morphs) if len(bones) or len(morphs) else last(cameras), camera_frames=last(cameras))


def foot_ik_off(body):
    """Whether the IK of both feet is off all through the VMD body, or its foot IK bones never move, as motion capture has it."""
    import numpy as np
    from .mmd.io import decode_name, ik_enabled, parse_vmd, wide_key
    data, spans, _ = _vmd_sections(body); feet = {wide_key(side + '足ＩＫ') for side in '左右'}
    (at, count), last = spans[0], vmd_info(body)['frames']
    if len(spans) > 5:
        on = ik_enabled(parse_vmd(data[:50] + bytes(20) + data[spans[5][0]:]), np.arange(last + 1))
        if all(foot in on and not on[foot].any() for foot in feet): return True
    names, places = (np.ndarray((count, *shape), kind, data, at + 4 + first, (111, *step)) for shape, kind, first, step in (((), 'S15', 0, ()), ((3,), '<f4', 19, (4,))))
    spelled = {name: wide_key(decode_name(name)) for name in np.unique(names)}
    return not any(np.ptp(places[np.isin(names, [name for name, key in spelled.items() if key == foot])], axis=0).any() for foot in feet & {*spelled.values()})


def dance_info(body, morph=None, camera=None):
    """{seconds, has_face, whole, ik_off} of a dance's VMDs, read without a bake: whole is False when the end of one was left out."""
    import numpy as np
    from .mmd.io import decode_name
    from .mmd.morph import load_slots, morph_key
    seconds, names, whole, slots = 0, set(), True, load_slots()
    for path, section, missing in ((body, 0, 'the body VMD moves no bone of a dancer'), (morph, 1, 'the face VMD moves no face'), (camera, 2, 'the camera VMD has no camera')):
        if path is None: continue
        info = vmd_info(path); data, spans, ends = _vmd_sections(path)
        need((info['bones'], info['morphs'] or info['gaze'], info['cameras'])[section], 'no_animation: ' + missing)
        # What the bake refuses (_read_checked_vmd_raw), in any part of the file.
        for (at, rows), (wide, first, values) in zip(spans, ((111, 19, 7), (23, 19, 1), (61, 4, 7))):
            if not rows: continue
            held = np.ndarray((rows, values), '<f4', data, at + 4 + first, (wide, 4))
            need(np.isfinite(held).all(), 'bad_vmd: a key holds no number')
            need(wide != 111 or (np.square(held[:, 3:].astype(float)).sum(1) > 1e-12).all(), 'bad_vmd: a key holds no rotation')
            need(np.ndarray((rows,), '<u4', data, at + 4 + first - 4, (wide,)).max() <= MAX_FRAME, 'bad_vmd: a key past frame %d' % MAX_FRAME)
        whole = whole and ends
        if section < 2 and len(spans) > 1 and spans[1][1]:
            names |= set(np.unique(np.ndarray((spans[1][1],), 'S15', data, spans[1][0] + 4, (23,))).tolist())
        if section == 0: seconds = info['frames'] / FPS
    return dict(seconds=seconds, has_face=any(morph_key(decode_name(name)) in slots for name in names), whole=whole, ik_off=foot_ik_off(body))


def merged_vmd(paths, output):
    """Writes the VMDs paths, each laid over those before it as MMD loads them, as one: their bones and morphs."""
    out = b''
    for section, width in ((0, 111), (1, 23)):
        rows, held = 0, b''
        for path in paths:
            data, spans, _ = _vmd_sections(path); out = out or data[:50]
            at, count = spans[section] if section < len(spans) else (0, 0)
            rows += count; held += data[at+4:at+4+count*width]
        out += struct.pack('<I', rows) + held
    Path(output).write_bytes(out + bytes(16)); return output  # no cameras, lights, shadows or IK switches


def _read_checked_vmd_raw(path):
    from .mmd.io import parse_vmd
    vmd = parse_vmd(_vmd_sections(path)[0])
    for key in vmd.morphs:
        need(math.isfinite(key.weight), 'invalid_vmd_morph')
    for key in vmd.bones:
        need(key.frame >= 0 and all(math.isfinite(x) for x in (*key.pos, *key.rot))
             and sum(x*x for x in key.rot) > 1e-12, 'invalid_vmd_transform')
    return vmd


def checked_vmd(path):
    from .mmd.io import last_frame
    vmd = _read_checked_vmd_raw(path)
    need(vmd.bones and last_frame(vmd) <= MAX_FRAME, 'vmd_frame_limit')
    return vmd


def checked_camera_vmd(path):
    from .mmd.io import last_frame
    vmd = _read_checked_vmd_raw(path)
    need(vmd.cameras and max(k[0] for k in vmd.cameras) <= MAX_FRAME and last_frame(vmd) <= MAX_FRAME, 'vmd_camera_frame_limit')
    for _, distance, center, euler, _, _, _ in vmd.cameras:
        need(all(math.isfinite(x) for x in (distance, *center, *euler)), 'invalid_vmd_camera')
    return vmd


def checked_morph_vmd(path):
    from .mmd.io import last_frame
    from .mmd.morph import EYES
    vmd = _read_checked_vmd_raw(path)
    need((vmd.morphs or any(k.name in EYES for k in vmd.bones)) and last_frame(vmd) <= MAX_FRAME, 'vmd_morph_limit')
    return vmd


def _s3_pchip_quat_derivatives(q_track, sample_rate):
    import numpy as np
    from .mmd import rotation
    from .mmd.morph import fritsch_carlson
    from .mmd.rotation import qconj, qmul

    frames = len(q_track)
    dq = qmul(q_track[1:], qconj(q_track[:-1]))
    dq = dq * np.where(dq[:, 3:4] < 0, -1.0, 1.0)
    omega_sec = rotation.as_rotvec(dq) * float(sample_rate)
    omega_k = fritsch_carlson(np.ones(frames - 1), omega_sec)
    pure = np.concatenate([omega_k, np.zeros((frames, 1), dtype=float)], axis=1)
    return 0.5 * qmul(pure, q_track)


# How far a pose between the kept keys may be from the baked one: radians, metres.
KEY_TURN, KEY_MOVE = math.radians(.05), 5e-5
TRACKS_AT_ONCE = 4


def kept_keys(values, slopes, sample_rate, tolerance):
    """The frames whose keys give the Hermite curve through values (F,C) with slopes (F,C) per second back within tolerance (the
    length of the difference) at each quarter of a frame: spans of 64 frames, halved where they stray."""
    import numpy as np
    last = len(values)-1; kept = [np.unique(np.r_[0:last:64, last])]; a, b = kept[0][:-1], kept[0][1:]
    def curve(a, b, when):
        h = (b-a)[:, None]/sample_rate; x = ((when-a)/(b-a))[:, None]
        return (2*x**3-3*x**2+1)*values[a]+(x**3-2*x**2+x)*h*slopes[a]+(3*x**2-2*x**3)*values[b]+(x**3-x**2)*h*slopes[b]
    quarter = np.arange(4*last); whole = curve(quarter//4, quarter//4+1, quarter/4)
    # Only the halves of a span that strayed can stray.
    while len(a):
        count = 4*(b-a); first = np.cumsum(count)-count; span = np.repeat(np.arange(len(a)), count); at = np.arange(len(span))-first[span]+4*a[span]
        stray = np.maximum.reduceat(np.linalg.norm(curve(a[span], b[span], at/4)-whole[at], axis=1), first) > tolerance
        a, b = (ends[stray & (b-a > 1)] for ends in (a, b)); middle = (a+b)//2; kept.append(middle)
        a, b = np.r_[a, middle], np.r_[middle, b]
    return np.sort(np.concatenate(kept))


def encode_clip(rig_doc, name, q, t, sample_rate, provenance, tangent_mode='linear', progress=lambda fraction: None):
    """q is made sign-continuous and normalised in place; 'pchip' emits C1 monotone Hermite tangents on the keys kept_keys picks,
    in EFKEY002, 'linear' secants on every frame, in EFKEY001."""
    import numpy as np
    frames, nodes = q.shape[:2]; need(frames >= 2 and nodes == len(rig_doc['nodes']), 'invalid_bake_shape')
    # ActorClip samples quaternion components independently, so adjacent signs stay continuous.
    q[1:] *= np.cumprod(np.where(np.sum(q[:-1]*q[1:], axis=-1, keepdims=True) < 0, -1, 1), axis=0)
    with np.errstate(invalid='ignore'):q /= np.linalg.norm(q, axis=-1, keepdims=True)
    need(np.isfinite(q).all() and np.isfinite(t).all(), 'nonfinite_bake')
    from . import keys_v2
    from .mmd.morph import pchip_slopes
    times = np.arange(frames)/sample_rate
    keys = bytearray(b'EFKEY001'); curves = []
    tracks = [(i, attribute, data) for i, node in enumerate(rig_doc['nodes']) for attribute, data in [('position', t[:, i]), ('rotation', q[:, i])]
              if not np.max(np.abs(data - np.asarray(node[attribute]))) < 1e-7]
    def eased(track):
        _, attribute, data = track; turns = attribute == 'rotation'
        slopes = _s3_pchip_quat_derivatives(data, sample_rate) if turns else np.stack([pchip_slopes(times, v) for v in data.T], 1)
        # A unit quaternion's difference is half the angle.
        return slopes, kept_keys(data, slopes, sample_rate, KEY_TURN/2 if turns else KEY_MOVE)
    with ThreadPoolExecutor(TRACKS_AT_ONCE) as pool:
        picked = pool.map(eased, tracks) if tangent_mode == 'pchip' else itertools.repeat((None, slice(None)))
        for done, ((i, attribute, data), (slopes, at)) in enumerate(zip(tracks, picked)):
            progress(done/len(tracks))
            for component in range(data.shape[1]):
                values = data[:, component]
                ts, vs = (times[:1], values[:1]) if np.max(np.abs(values-values[0])) < 1e-8 else (times[at], values[at])
                offset = len(keys)
                batch = np.zeros(len(ts), dtype=keys_v2.KEY)
                batch['t'] = ts
                batch['wi'] = batch['wo'] = 1/3
                with np.errstate(over='raise'):
                    batch['v'] = vs
                    if tangent_mode == 'pchip':
                        batch['i'] = batch['o'] = slopes[at, component] if len(ts) > 1 else 0
                    else:
                        batch['i'][0] = batch['o'][-1] = 0
                        batch['i'][1:] = batch['o'][:-1] = np.diff(vs)/np.diff(ts)
                keys.extend(memoryview(batch).cast('B'))
                curves.append(dict(node=i, attribute=attribute, component=component, offset=offset,
                                   count=len(ts), stride=28, pre_wrap=1, post_wrap=1))
    need(curves, 'vmd_has_no_target_motion')
    metadata = dict(schema='metal-actor-clip-v1', name=name, length=float(times[-1]), frame_rate=sample_rate,
        loop=False, curves=curves,
        curve_provenance=dict(dict(kind='external-vmd-retargeted-linear-samples'), **provenance))
    return metadata, keys_v2.encode(bytes(keys), metadata) if tangent_mode == 'pchip' else bytes(keys)


def append_clip(package, stage, archive_name, rig_doc, name, q, t, sample_rate, provenance, tangent_mode='linear'):
    archive = read_json(package.root/archive_name)
    need(name not in {c['name'] for c in archive['clips']}, 'motion_already_imported')
    clips = str(PurePosixPath(archive_name).parent/'clips'); folder = package.root/clips; folded = clip_name(name).casefold()
    need(not folder.is_dir() or all(p.name.rpartition('.')[0].casefold() != folded for p in folder.iterdir()), 'clip_name_collision:'+name)
    metadata, keys = encode_clip(rig_doc, name, q, t, sample_rate, provenance, tangent_mode=tangent_mode)
    out = stage/clips; out.mkdir(parents=True, exist_ok=True)
    (out/(name+'.keys')).write_bytes(keys)
    metadata = dict(metadata, keys=dict(file=f'{clips}/{name}.keys'))
    write_json(out/(name+'.json'), metadata)
    archive['clips'].append(dict(file=f'{clips}/{name}.json', name=name, length=metadata['length'], loop=False, curve_count=len(metadata['curves'])))
    write_json(stage/archive_name, archive)
    return metadata


def extended_float(raw):
    """An 80-bit big-endian IEEE 754 extended float, AIFF's sample rate."""
    exponent, mantissa = struct.unpack('>HQ', raw)
    need(not exponent >> 15 and exponent != 0x7FFF, 'music_format: AIFF sample rate')
    try: value = math.ldexp(mantissa, exponent - 16383 - 63)
    except OverflowError as error: raise ValueError('music_format: AIFF sample rate') from error
    need(math.isfinite(value), 'music_format: AIFF sample rate')
    return value


def aiff_to_wav(source, target):
    """For Windows' decoder, which reads no AIFF; AIFF-C only uncompressed: NONE or little-endian sowt."""
    data = Path(source).read_bytes()
    need(len(data) >= 12 and data[:4] == b'FORM' and data[8:12] in (b'AIFF', b'AIFC'), 'music_format: no AIFF header')
    chunks, at = {}, 12
    while at + 8 <= len(data):
        name, size = data[at:at+4], struct.unpack('>I', data[at+4:at+8])[0]
        chunks.setdefault(name, data[at+8:at+8+size]); at += 8 + size + (size & 1)
    comm, ssnd = chunks.get(b'COMM', b''), chunks.get(b'SSND', b'')
    need(len(comm) >= 18 and len(ssnd) >= 8, 'music_format: AIFF without COMM or SSND')
    channels, frames, bits = struct.unpack('>hIh', comm[:8])
    rate = round(extended_float(comm[8:18]))
    compression = comm[18:22] if data[8:12] == b'AIFC' else b'NONE'
    need(compression in (b'NONE', b'sowt'), 'music_format: compressed AIFF-C ' + compression.decode('latin-1'))
    need(channels > 0 and 1 <= bits <= 32 and rate > 0, 'music_format: AIFF channels, sample size or rate')
    # Samples are left-justified in whole bytes, so a WAV of that width holds them unchanged.
    width = (bits + 7) // 8
    offset = struct.unpack('>I', ssnd[:4])[0]
    sound = ssnd[8+offset:8+offset+frames*channels*width]
    need(len(sound) == frames*channels*width, 'music_format: AIFF sound data shorter than COMM says')
    if width == 1: pcm = sound.translate(bytes((b + 128) & 255 for b in range(256)))  # WAV's 8-bit samples are unsigned
    elif compression == b'sowt': pcm = sound
    else:
        pcm = bytearray(len(sound))
        for byte in range(width): pcm[byte::width] = sound[width-1-byte::width]
    with wave.open(str(target), 'wb') as audio:
        audio.setnchannels(channels); audio.setsampwidth(width); audio.setframerate(rate); audio.writeframes(pcm)
    return target


def mp3_trim(f):
    """codec_trim of an MP3 with a Xing/Info frame. Media Foundation decodes that frame as silence and takes its own 529-frame
    decoder delay off; afconvert skips the frame and the LAME tag's delay and padding (FFmpeg's mp3dec.c mp3_parse_info_tag)."""
    head = f.read(10)
    if head[:3] == b'ID3' and len(head) == 10:
        f.seek(10 + (head[6]<<21 | head[7]<<14 | head[8]<<7 | head[9]) + (10 if head[5] & 0x10 else 0))
    else: f.seek(0)
    frame = f.read(192)  # header, side information, Xing fields and LAME tag
    if len(frame) < 4 or frame[0] != 0xFF or frame[1] & 0xE0 != 0xE0 or (frame[1]>>1) & 3 != 1 or (frame[1]>>3) & 3 == 1: return None
    mpeg1, mono = (frame[1]>>3) & 3 == 3, frame[3]>>6 == 3
    per_frame, at = (1152, 4 + (17 if mono else 32)) if mpeg1 else (576, 4 + (9 if mono else 17))
    if frame[at:at+4] not in (b'Xing', b'Info') or len(frame) < at + 12: return None
    flags = struct.unpack('>I', frame[at+4:at+8])[0]; at += 8
    frames = struct.unpack('>I', frame[at:at+4])[0] if flags & 1 else None
    at += 4*bool(flags & 1) + 4*bool(flags & 2) + 100*bool(flags & 4) + 4*bool(flags & 8)
    tag, delay, padding = frame[at:at+36], 0, 0
    if len(tag) == 36 and tag[:4] in (b'LAME', b'Lavf', b'Lavc'): delay, padding = tag[21]<<4 | tag[22]>>4, (tag[22] & 15)<<8 | tag[23]
    return per_frame + delay, None if frames is None else frames*per_frame - delay - padding


def boxes(f, start, end):
    while start + 8 <= end:
        f.seek(start); raw = f.read(8)
        if len(raw) < 8: return
        size, kind = struct.unpack('>I4s', raw); head = 8
        if size == 1:
            if start + 16 > end: return
            ext = f.read(8)
            if len(ext) < 8: return
            size, head = struct.unpack('>Q', ext)[0], 16
        elif size == 0: size = end - start
        if size < head: return
        yield kind, start + head, min(start + size, end)
        start += size


class Mp4Sound:
    """The boxes of an MP4's sound track; track is None without one."""
    def __init__(self, f, size):
        self.f, self.track, self.moov = f, None, None
        self.moov = self.child((0, size), b'moov')
        for kind, a, b in boxes(f, *self.moov) if self.moov else ():
            if kind == b'trak' and (hdlr := self.child((a, b), b'mdia', b'hdlr')) and self.read(hdlr, 8, 4) == b'soun': self.track = (a, b); break

    def child(self, box, *kinds):
        for kind in kinds:
            box = box and next(((a, b) for k, a, b in boxes(self.f, *box) if k == kind), None)
        return box

    def read(self, box, at, length):
        if not box or at < 0 or length < 0 or box[0] + at + length > box[1]: return b''
        self.f.seek(box[0] + at); return self.f.read(length)

    def timescale(self, box):
        if not box: return 0
        raw = self.read(box, 20 if self.read(box, 0, 1) == b'\1' else 12, 4)
        return struct.unpack('>I', raw)[0] if len(raw) == 4 else 0

    def edits(self):
        """[(start in the track's own time units or -1 for silence, length, 0 in a last one that runs on)] of its edit list (ISO/IEC
        14496-12 8.6.6), with the units per second."""
        elst = self.child(self.track, b'edts', b'elst')
        head = self.read(elst, 4, 4)
        rate, movie = self.timescale(self.child(self.track, b'mdia', b'mdhd')), self.timescale(self.child(self.moov, b'mvhd'))
        if len(head) != 4 or rate <= 0 or movie <= 0: return [], rate
        wide = self.read(elst, 0, 1) == b'\1'; step = 20 if wide else 12
        count = min(struct.unpack('>I', head)[0], MAX_ELST_ENTRIES, max(0, (elst[1] - elst[0] - 8) // step))
        rows = [struct.unpack('>Qq' if wide else '>Ii', self.read(elst, 8 + n * step, 16 if wide else 8)) for n in range(count)]
        return [(media, round(duration * rate / movie)) for duration, media in rows], rate

    def priming(self):
        """The frames of AAC's usual encoder delay; 0 for another codec."""
        stsd = self.child(self.track, b'mdia', b'minf', b'stbl', b'stsd')
        return 2112 if stsd and self.read(stsd, 12, 4) == b'mp4a' else 0


def mp4_trim(f, size):
    """codec_trim of an MP4, which Media Foundation decodes whole: the sound track's iTunSMPB (Apple's gapless tag), else its
    edit, else AAC's priming as afconvert takes it."""
    sound = Mp4Sound(f, size)
    if not sound.track: return None
    ilst = sound.child(sound.moov, b'udta', b'meta')
    ilst = ilst and ilst[1] - ilst[0] >= 4 and sound.child((ilst[0] + 4, ilst[1]), b'ilst')
    for kind, a, b in boxes(f, *ilst) if ilst else ():
        name, data = sound.child((a, b), b'name'), sound.child((a, b), b'data')
        if kind == b'----' and name and data and sound.read(name, 4, 8) == b'iTunSMPB':
            if data[1] - data[0] < 8: continue
            fields = sound.read(data, 8, data[1] - data[0] - 8).split()
            if len(fields) >= 4:
                try: return int(fields[1], 16), int(fields[3], 16) or None
                except ValueError: continue
    for media, length in sound.edits()[0]:
        if media >= 0: return media, length or None
    return (sound.priming(), None) if sound.priming() else None


def mp4_pieces(source, plain):
    """[(first frame or -1 for silence, frames or None for all the rest)], at 48 kHz, of the decoded copy plain that an MP4 of several
    edits plays; None for any other file, and no copy. Neither platform's decoder follows such a list: plain has none, nor the gapless tag."""
    with open(source, 'rb') as f:
        if f.read(8)[4:] != b'ftyp': return None
        sound = Mp4Sound(f, os.fstat(f.fileno()).st_size)
        edits, rate = sound.edits() if sound.track else ([], 0)
        if len(edits) < 2: return None
        # afconvert takes off the priming it guesses; Media Foundation decodes from the first frame.
        lead, edts = sound.priming() if sys.platform != 'win32' else 0, sound.child(sound.track, b'edts')
        f.seek(0); data = bytearray(f.read())
    data[edts[0]-4:edts[0]] = b'free'
    plain.write_bytes(data.replace(b'iTunSMPB', b'iTunNone'))
    at = lambda units: round(units * 48000 / rate)
    return [(at(max(media - lead, 0)) if media >= 0 else -1, at(length) if length else None) for media, length in edits]


def codec_trim(source):
    """(frames to skip, frames to keep or None for all the rest), at the source's rate, for Media Foundation to give what afconvert
    gives; None when they already match."""
    with open(source, 'rb') as f:
        if f.read(8)[4:] == b'ftyp': return mp4_trim(f, os.fstat(f.fileno()).st_size)
        f.seek(0); return mp3_trim(f)


def decoder(source, decoded, tmp, whole):
    if sys.platform != 'win32': return ['/usr/bin/afconvert','-f','WAVE','-d','LEI16@48000','-c','2',str(source),str(decoded)]
    if source.suffix.lower() in ('.aif', '.aiff'): source = aiff_to_wav(source, Path(tmp)/'aiff.wav')
    trim = None if whole else codec_trim(source)
    # A library path carries \\?\, which Media Foundation reads as a network path.
    return [native_library.path('music'), plain_path(source), plain_path(decoded)] + ([str(n) for n in trim if n is not None] if trim else [])


def joined(decoded, pieces, output):
    """The pieces of mp4_pieces of the WAV decoded, one after the other."""
    with wave.open(str(decoded), 'rb') as audio, wave.open(str(output), 'wb') as out:
        out.setparams(audio.getparams()); width = audio.getnchannels() * audio.getsampwidth()
        for first, frames in pieces:
            if first < 0: out.writeframes(bytes(min(frames or 0, 48000 * MAX_SECONDS) * width)); continue
            audio.setpos(min(first, audio.getnframes()))
            out.writeframes(audio.readframes(audio.getnframes() if frames is None else frames))
    return output


@contextlib.contextmanager
def decoded_music(source):
    """source as a 48 kHz 16-bit stereo WAV, gone when the context ends."""
    with tempfile.TemporaryDirectory(prefix='agentic-complex-bgm-') as tmp:
        decoded, plain = Path(tmp)/'decoded.wav', Path(tmp)/'plain.m4a'
        pieces = mp4_pieces(source, plain)
        result = subprocess.run(decoder(plain if pieces else source, decoded, tmp, whole=pieces is not None), capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=120)
        # music-decode's exit code without Media Foundation.
        need(sys.platform != 'win32' or result.returncode != 3, 'music_decoder: '+result.stderr[-800:].strip())
        need(result.returncode == 0, f'music_unreadable: {source.name}: {result.stderr[-800:].strip()}')
        if pieces: decoded = joined(decoded, pieces, Path(tmp)/'joined.wav')
        with wave.open(str(decoded),'rb') as audio:
            need(audio.getnchannels()==2 and audio.getframerate()==48000 and audio.getsampwidth()==2, 'unexpected_bgm_format')
            yield audio


def check_music(source):
    need(source.is_file() and not source.is_symlink(), 'music_unreadable: no file: '+plain_path(source))
    need(source.stat().st_size <= MAX_MUSIC_BYTES, f'music_too_large: {source.name}')
    with decoded_music(source): pass


def excerpt(source, start, frames):
    """(the frames of source from start seconds on, how many of them are silence after its end); a negative start leads with -start seconds of silence."""
    need(math.isfinite(start), 'invalid_bgm_start')
    with decoded_music(source) as audio:
        lead=min(frames, max(0, round(-start*48000)))
        audio.setpos(min(audio.getnframes(), max(0, round(start*48000))))
        raw=bytes(lead*4)+audio.readframes(frames-lead)
    missing=frames-len(raw)//4
    return raw+bytes(missing*4), missing


def mixed(music, vocal, volume):
    """The PCM music with vocal at volume (1 as it is) over it, all of it lowered as far as its peak needs not to clip."""
    import numpy as np
    total = np.frombuffer(music, '<i2').astype(np.float32); total += np.frombuffer(vocal, '<i2') * np.float32(volume)
    peak = max(total.max() / 32767, total.min() / -32768)
    if peak > 1: total /= peak
    return np.rint(total).astype('<i2').tobytes()


def prepare_music(source, output, start, duration, vocal=None):
    """Writes duration seconds of source from start on to output, with vocal (its file, start and volume) mixed over it."""
    source = Path(source); frames = max(1, math.ceil(duration*48000))
    raw, missing = excerpt(source, start, frames)
    if vocal: raw = mixed(raw, excerpt(Path(vocal[0]), vocal[1], frames)[0], vocal[2])
    output.parent.mkdir(parents=True,exist_ok=True)
    output.unlink(missing_ok=True)  # in a stage it may be a link to the live package's file
    with wave.open(str(output),'wb') as audio:
        audio.setparams((2,2,48000,0,'NONE','not compressed')); audio.writeframes(raw)
    return dict(source=source.name, source_start_seconds=start, padded_frames=missing, frames=frames, sample_rate=48000)


def taken_names(package):
    archive = package.resolve(package.native_entry['actor_archive'])
    names = {c['name'] for c in read_json(archive)['clips']}
    # A package file keeps the files of a clip the user removed.
    clips = archive.parent/'clips'
    if clips.is_dir(): names |= {p.name.rpartition('.')[0] for p in clips.iterdir()}
    for section in ('animation', 'interaction'):
        path = package.root/section/'actions.json'
        if path.is_file(): names |= {row['id'] for row in read_json(path)['actions']}
    return {name.casefold() for name in names}


def bake_dance(package, folder, action, body, morph=None, camera=None, foot_ik=True, progress=None, *, fits):
    """Writes into folder what the renderers play of the VMD dance action on package's rig, but its music (hc_dance.h): body.json,
    body.keys, face.json and camera.json. Returns its dance.json, `report` for the dance page beside what they read; progress(stage,
    fraction) is told sample, retarget, follow and write. foot_ik: False leaves the legs as their own bones have them, True goes by the file's IK
    switches and holds a foot where it stands. fits: the folder secondary_fit keeps its models in."""
    import numpy as np
    from .mmd.io import Vmd, last_frame
    from .mmd.skeleton import MmdSkeleton
    from .mmd.native_rig import NativeRig, package_humanoid
    from .mmd.rig_math import Retarget
    from .mmd.retarget import VmdToNative
    from . import secondary_fit
    progress = progress or (lambda stage, fraction: None)
    progress('sample', 0)
    clip='imported_vmd_'+action.removeprefix('mmd_'); clip_name(clip)
    vmd=checked_vmd(body)
    extra_morph=checked_morph_vmd(morph) if morph else None
    camera_vmd=checked_camera_vmd(camera) if camera else None
    last=last_frame(vmd); need(0 < last <= MAX_SECONDS*FPS, 'motion_range_limit_360_seconds')
    frames=np.arange(last+1, dtype=float)
    sk=MmdSkeleton()
    if not foot_ik: vmd.iks=[(0,True,[(ik['name'],False) for ik in sk.iks])]
    ev=sk.evaluate_vmd(vmd, frames)
    progress('sample', 1); progress('retarget', 0)
    rig_doc,rig_package=package_rig(package); humanoid=package_humanoid(package); rig=NativeRig(rig_doc,humanoid)
    conv=VmdToNative(rig,Retarget,sk); bake=conv.bake(ev,foot_ik=foot_ik,progress=lambda fraction:progress('retarget',fraction))
    q,t=rig.unity_pose(bake['Q'],bake['T'])
    own={rig.nodes[j]['name'] for j in conv.twist_nodes}
    try: follows=secondary_fit.load(package,fits)
    except ValueError as error:
        if str(error)!='too_few_clips': raise  # she has too few clips to learn from, and dances with these bones at rest
    else: q,t=secondary_fit.follow(follows,rig_doc,q,t,own,lambda fraction:progress('follow',fraction))
    progress('write', 0)
    provenance=dict(source_model='authored-standard-control-reference-v1',source_start_seconds=0.0,foot_ik=foot_ik,
                    rig_package=rig_package,coordinate_boundary='MMD mirrorZ -> calibrated RH -> Unity mirrorX')
    metadata,keys=encode_clip(rig_doc,clip,q,t,FPS,provenance,tangent_mode='pchip',progress=lambda fraction:progress('write',fraction))
    folder=Path(folder)
    write_json(folder/'body.json',dict(metadata,keys=dict(file='body.keys'))); (folder/'body.keys').write_bytes(container.compressed_keys(keys))
    report=dict(face=None,cuts=None)
    source_origin=conv.origin(conv.src.positions(ev['wp'][:1],ev['wq'][:1])[0,conv.ret.si['Hips']])
    to_rig=dict(scale=float(conv.ret.scale),basis=conv.level.tolist(),source_origin=source_origin.tolist(),
                rig_origin=conv.rig.rest[conv.rig.hips,:3,3].tolist(),unity_mirror='x')
    if camera_vmd:
        from .mmd import camera as mmd_camera
        sampled=mmd_camera.sample(camera_vmd.cameras,frames)
        document=mmd_camera.document(clip,sampled,to_rig); report['cuts']=document['cuts']
        write_json(folder/'camera.json',document)
    from .mmd import morph as mmd_morph
    files=[x for x in (vmd,extra_morph) if x]
    # As in MMD, a face file's eye keys are laid over the body file's.
    eyes=Vmd(bones=[k for x in files for k in x.bones if k.name in mmd_morph.EYES])
    face=face_clip(package,action,[mmd_morph.sampled(x.morphs,frames) for x in files],mmd_morph.load_slots(),lambda controls:mmd_morph.look(eyes,frames,controls))
    if face:
        write_json(folder/'face.json',face['document'])
        report['face']={key:face[key] for key in ('mapped','unmapped')}
    stance_start,stance_end=stances(rig_doc,q,t,humanoid=humanoid)
    progress('write', 1)
    return dict(action=action,clip=clip,length=metadata['length'],stance_start=stance_start,stance_end=stance_end,
                face=face is not None,camera=camera_vmd is not None,to_rig=to_rig,report=report)


def package_rig(package):
    archive=read_json(package.resolve(package.native_entry['actor_archive']))
    return read_json(package.resolve(archive['rig'])),f'{package.id}@{package.version}'


def package_face(package):
    """(face controls, emotion map, morph map or None, {control: its value with the eyes closed} or None); None without the
    first two."""
    animation=package.root/'animation'
    controls,emotion,override=(animation/x for x in ['original-face-controls.json','emotion-lipsync.json','mmd-morph-map.json'])
    if not (controls.is_file() and emotion.is_file()):return None
    pack=read_json(package.root/package.native_entry['presentation']['file'])
    palette=read_json(pack_rows.resolve(package.root,pack_rows.single(pack,'animation','palette_contract')))
    curves=palette.get('blink',{}).get('curves')
    blink={c['control']:max(k['value'] for k in c['curve']['m_Curve']) for c in curves} if curves else None
    controls=read_json(controls)
    # The renderers' blush control (facial_animation.h); a face material without the texture would turn white.
    source=read_json(package.resolve(package.native_entry['source']))
    if any(r.get('names')==['_EmotionMap'] and 'file' in r for d in source['draws'] for r in d['resources']):controls['controls'].append(dict(name='blush',bones=[],blend_shapes=['blush']))
    return controls,read_json(emotion),read_json(override) if override.is_file() else None,blink


def face_clip(package,title,sources,slots,look=lambda controls:{}):
    """clip['face'], or None when it would move nothing, of sources, each {name: its weight at every frame}; slots: the slot of each
    known name; look(her face controls): more {control: its values}."""
    import numpy as np
    from .mmd import morph
    inputs=package_face(package)
    if not inputs:return None
    mapping=morph.resolve(*inputs,slots)
    names=set().union(*sources); mapped=sorted(names&mapping.keys()); dense=look(inputs[0])
    for tracks in sources:
        for k,arr in morph.bake(tracks,mapping).items():dense[k]=np.clip(dense[k]+arr,0,1) if k in dense else arr
    if not dense:return None
    curves={c:morph.simplify(v,morph.TOLERANCE) for c,v in dense.items()}; frames=len(next(iter(dense.values())))
    blink=any(slots.get(x) in ('blink','blink_l','blink_r') for x in mapped)
    return dict(document=morph.clip_document(title,(frames-1)/morph.FPS,curves,blink),mapped=mapped,unmapped=sorted(names-mapping.keys()),
                mapping='package' if inputs[2] is not None else 'default')


def load_media(root,pack):
    # A package whose last track was removed still ships the old document; pack no longer lists it.
    return read_json(root/'animation/motion-media.json') if pack_rows.listed(pack,'animation','motion-media.json') else \
        dict(schema='endfield-motion-media/v1',tracks=[])


def install_clips(package,stage,clips,report_name,report):
    """Add each clip to package's archive, palette and action menu in stage; returns the document report([(metadata, music info)])
    gives, also written to provenance/<report_name>.json.

    A clip holds name, action, title, trigger, q/t in Unity coordinates (F×N×4, F×N×3), provenance, bgm (None or source/start/file),
    and optionally face."""
    from .clip_measure import Body,fits_bust
    from .mmd.native_rig import package_humanoid
    root,stage=package.root,Path(stage)
    humanoid=package_humanoid(package)
    archive_name,pack_name=(relative(package.native_entry[key]['file']) for key in ('actor_archive','presentation'))
    rig_doc=read_json(root/read_json(root/archive_name)['rig']['file'])
    pack=read_json(root/pack_name)
    palette_name=relative(pack_rows.single(pack,'animation','palette_contract')); palette=read_json(pack_rows.resolve(root,palette_name))
    def change(name,fn):
        d=read_json(root/name);fn(d);write_document(stage/name,d)
    def listed(name):
        if not pack_rows.listed(pack,'animation',name):pack['animation']['data'].append(dict(file='animation/'+name))
    installed=[]
    for clip in clips:
        name,action,q,t,bgm=clip['name'],clip['action'],clip['q'],clip['t'],clip['bgm']
        metadata=append_clip(package,stage,archive_name,rig_doc,name,q,t,clip.get('sample_rate',30),clip['provenance'],tangent_mode=clip.get('tangent_mode','pchip'))
        stance_start,stance_end=stances(rig_doc,q,t,humanoid=humanoid)
        palette['clips'].append(dict(name=name,loop=False,length=metadata['length']))
        change('animation/intent-motion-map.json',lambda d:d['clips'].update({name:dict(interruptible=True,end_at_length=True)}))
        change('animation/actions.json',lambda d:d['actions'].append(dict(id=action,name=clip['title'],section='idle',clips=[name],trigger=clip['trigger'],duration=metadata['length'])))
        row=dict(stance_start=stance_start,stance_end=stance_end);row['fits_bust']=fits_bust(Body(root),name,row,added=True)
        change('interaction/motion-metadata.json',lambda d:d['clips'].update({name:row}))
        change('interaction/blend-times.json',lambda d:d['clips'].update({name:dict(blend_in_s=0 if bgm else .25)}))
        music_info=None;face=clip.get('face')
        if face:
            face_name='animation/face/'+name+'.json';write_json(stage/face_name,face['document'])
            library_path=root/'animation/facial-animations.json'
            library=read_json(library_path) if library_path.is_file() else dict(schema='endfield-runtime-facial-library/v1',
                character=pack['id'],clips=[])
            library['clips'].append(dict(id=action,name=clip['title'],duration=metadata['length'],animation=dict(file=face_name),motion_only=True))
            write_json(stage/'animation/facial-animations.json',library);listed('facial-animations.json')
        if bgm or face:
            media=load_media(root,pack)
            track=dict(action=action,clip=name,length=metadata['length'])
            if bgm:
                music='animation/music/'+bgm['file'];music_info=prepare_music(bgm['source'],stage/music,bgm['start'],metadata['length'])
                track.update(audio=dict(file=music),sample_rate=48000,channels=2)
            if face:track['face']=dict(facial_animation=action)
            media['tracks'].append(track)
            write_json(stage/'animation/motion-media.json',media);listed('motion-media.json')
        installed.append((metadata,music_info))
    write_json(stage/palette_name,palette)
    if (root/'animation'/GRAPH).is_file():
        # From the old graph's poses, as motion_import.edit does; the new clips are unmeasured.
        write_graph(stage,pack_graph(package.id,root,previous=read_json(root/'animation'/GRAPH)))
    write_json(stage/pack_name,pack)
    document=report(installed)
    write_json(stage/'provenance'/(report_name+'.json'),document)
    return document
