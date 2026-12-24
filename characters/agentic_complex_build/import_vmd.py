"""Compile a VMD onto a character's native rig, into its overlay stage."""
from pathlib import Path, PurePosixPath
import contextlib
import math
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import wave

from character import pack_rows
from character_library import read_json, write_json, need
from infra.platform import plain_path
from . import native_library
from .common import clip_name
from .package_copy import slug, unique
from .stance import stances
from .motion_import.edit import write_document
from .motion_import.take import FPS, MAX_SECONDS, audio_track, report_document
from .motion_graph import FILE as GRAPH,pack_graph,write_graph

MAX_MUSIC_BYTES = 256 * 1024**2
MAX_ELST_ENTRIES = 4096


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
    """What a VMD holds, read without its poses: the scan of a folder of dances reads hundreds."""
    import numpy as np
    from .mmd.io import decode_name
    data, spans, _ = _vmd_sections(path)
    def column(section, width, kind, at):
        offset, count = spans[section] if section < len(spans) else (0, 0)
        return np.ndarray((count,), kind, data, offset + 4 + at, (width,)) if count else np.empty(0, kind)
    bones, morphs, cameras = column(0, 111, '<u4', 15), column(1, 23, '<u4', 15), column(2, 61, '<u4', 0)
    need(np.isfinite(column(1, 23, '<f4', 19)).all(), 'bad_vmd: morph weight')
    last = lambda *columns: max((int(c.max()) for c in columns if len(c)), default=0)
    return dict(bones=len(bones), cameras=len(cameras), morphs=len(np.unique(column(1, 23, 'S15', 0))),
                model=decode_name(data[30:50]), frames=last(bones, morphs) if len(bones) or len(morphs) else last(cameras))


def _read_checked_vmd_raw(path):
    from .mmd.io import parse_vmd
    data, _, whole = _vmd_sections(path)
    vmd = parse_vmd(data); vmd.whole = whole
    for key in vmd.morphs:
        need(math.isfinite(key.weight), 'invalid_vmd_morph')
    return vmd


def checked_vmd(path):
    from .mmd.io import last_frame
    vmd = _read_checked_vmd_raw(path)
    need(vmd.bones and last_frame(vmd) <= 54000, 'vmd_frame_limit')
    for key in vmd.bones:
        need(key.frame >= 0 and all(math.isfinite(x) for x in (*key.pos, *key.rot))
             and sum(x*x for x in key.rot) > 1e-12, 'invalid_vmd_transform')
    return vmd


def checked_camera_vmd(path):
    from .mmd.io import last_frame
    vmd = _read_checked_vmd_raw(path)
    need(vmd.cameras and max(k[0] for k in vmd.cameras) <= 54000 and last_frame(vmd) <= 54000, 'vmd_camera_frame_limit')
    for _, distance, center, euler, _, _, _ in vmd.cameras:
        need(all(math.isfinite(x) for x in (distance, *center, *euler)), 'invalid_vmd_camera')
    return vmd


def checked_morph_vmd(path):
    from .mmd.io import last_frame
    vmd = _read_checked_vmd_raw(path)
    need(vmd.morphs and last_frame(vmd) <= 54000, 'vmd_morph_limit')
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


def encode_clip(rig_doc, name, q, t, sample_rate, provenance, tangent_mode='linear'):
    """q is made sign-continuous and normalised in place; 'pchip' emits C1 monotone Hermite tangents, 'linear' secants."""
    import numpy as np
    frames, nodes = q.shape[:2]; need(frames >= 2 and nodes == len(rig_doc['nodes']), 'invalid_bake_shape')
    need(np.isfinite(q).all() and np.isfinite(t).all(), 'nonfinite_bake')
    # ActorClip samples quaternion components independently, so adjacent signs stay continuous.
    for f in range(1, frames):
        q[f] *= np.where(np.sum(q[f-1]*q[f], axis=1, keepdims=True) < 0, -1, 1)
    q /= np.linalg.norm(q, axis=-1, keepdims=True)
    from .keys_v2 import KEY
    from .mmd.morph import pchip_slopes
    times = np.arange(frames)/sample_rate
    records = np.empty(frames, dtype=KEY)
    records['t'] = times
    records['wi'] = records['wo'] = 1/3
    records['m'] = 0
    keys = bytearray(b'EFKEY001'); curves = []
    for i, node in enumerate(rig_doc['nodes']):
        for attribute, data in [('position', t[:, i]), ('rotation', q[:, i])]:
            if np.max(np.abs(data - np.asarray(node[attribute]))) < 1e-7: continue
            dq_dt = (_s3_pchip_quat_derivatives(data, sample_rate)
                     if tangent_mode == 'pchip' and attribute == 'rotation'
                     else None)
            for component in range(data.shape[1]):
                values = data[:, component]
                ts, vs = (times[:1], values[:1]) if np.max(np.abs(values-values[0])) < 1e-8 else (times, values)
                offset = len(keys)
                batch = records[:len(ts)]
                with np.errstate(over='raise'):
                    batch['v'] = vs
                    if tangent_mode == 'pchip':
                        d = (dq_dt[:, component] if dq_dt is not None and len(ts) >= 2
                             else pchip_slopes(ts, vs))
                        batch['i'] = batch['o'] = d
                    else:
                        batch['i'][0] = batch['o'][-1] = 0
                        slopes = np.diff(vs)/np.diff(ts)
                        batch['i'][1:] = batch['o'][:-1] = slopes
                keys.extend(memoryview(batch).cast('B'))
                curves.append(dict(node=i, attribute=attribute, component=component, offset=offset,
                                   count=len(ts), stride=28, pre_wrap=1, post_wrap=1))
    need(curves, 'vmd_has_no_target_motion')
    metadata = dict(schema='metal-actor-clip-v1', name=name, length=float(times[-1]), frame_rate=sample_rate,
        loop=False, curves=curves,
        curve_provenance=dict(dict(kind='external-vmd-retargeted-linear-samples'), **provenance))
    return metadata, bytes(keys)


def append_clip(package, stage, archive_name, rig_doc, name, q, t, sample_rate, provenance, tangent_mode='linear'):
    import numpy as np
    archive = read_json(package.root/archive_name)
    need(name not in {c['name'] for c in archive['clips']}, 'motion_already_imported')
    clips = str(PurePosixPath(archive_name).parent/'clips'); folder = package.root/clips; folded = clip_name(name).casefold()
    need(not folder.is_dir() or all(p.name.rpartition('.')[0].casefold() != folded for p in folder.iterdir()), 'clip_name_collision:'+name)
    metadata, keys = encode_clip(rig_doc, name, q, t, sample_rate, provenance, tangent_mode=tangent_mode)
    frames, nodes = q.shape[:2]; times = np.arange(frames)/sample_rate
    out = stage/clips; out.mkdir(parents=True, exist_ok=True)
    (out/(name+'.keys')).write_bytes(keys)
    oracle = bytearray(b'EFPOSE01'); samples=[]
    for frame in sorted({0, frames//2, frames-1}):
        offset = len(oracle)
        for i, node in enumerate(rig_doc['nodes']):
            oracle.extend(struct.pack('<10f', *t[frame,i], *q[frame,i], *node['scale']))
        samples.append(dict(time=float(times[frame]), offset=offset, node_count=nodes, stride=40))
    (out/(name+'.oracle')).write_bytes(oracle)
    metadata = dict(metadata, keys=dict(file=f'{clips}/{name}.keys'), oracle=dict(file=f'{clips}/{name}.oracle'), samples=samples,
                    independent_game_oracle=False)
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
    if frame[at:at+4] not in (b'Xing', b'Info') or len(frame) < at + 8: return None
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


def mp4_trim(f, size):
    """codec_trim of an MP4, which Media Foundation decodes whole: the sound track's iTunSMPB (Apple's gapless tag), else its
    first edit (ISO/IEC 14496-12 8.6.6), else AAC's 2112 priming as afconvert takes it."""
    def child(box, *kinds):
        for kind in kinds:
            box = box and next(((a, b) for k, a, b in boxes(f, *box) if k == kind), None)
        return box
    def read(box, at, length):
        if not box or at < 0 or length < 0 or box[0] + at + length > box[1]: return b''
        f.seek(box[0] + at); return f.read(length)
    def timescale(box):
        if not box: return 0
        raw = read(box, 20 if read(box, 0, 1) == b'\1' else 12, 4)
        return struct.unpack('>I', raw)[0] if len(raw) == 4 else 0
    moov = child((0, size), b'moov')
    if not moov: return None
    for kind, a, b in boxes(f, *moov):
        if kind == b'trak' and (hdlr := child((a, b), b'mdia', b'hdlr')) and read(hdlr, 8, 4) == b'soun': track = (a, b); break
    else: return None
    ilst = child(moov, b'udta', b'meta')
    ilst = ilst and ilst[1] - ilst[0] >= 4 and child((ilst[0] + 4, ilst[1]), b'ilst')
    for kind, a, b in boxes(f, *ilst) if ilst else ():
        name, data = child((a, b), b'name'), child((a, b), b'data')
        if kind == b'----' and name and data and read(name, 4, 8) == b'iTunSMPB':
            if data[1] - data[0] < 8: continue
            fields = read(data, 8, data[1] - data[0] - 8).split()
            if len(fields) >= 4:
                try: return int(fields[1], 16), int(fields[3], 16) or None
                except ValueError: continue
    if elst := child(track, b'edts', b'elst'):
        head = read(elst, 4, 4)
        if len(head) == 4:
            wide, count = read(elst, 0, 1) == b'\1', struct.unpack('>I', head)[0]
            step = 20 if wide else 12
            limit = min(count, MAX_ELST_ENTRIES, max(0, (elst[1] - elst[0] - 8) // step))
            for at in range(8, 8 + limit * step, step):
                raw = read(elst, at, 16 if wide else 8)
                if len(raw) < (16 if wide else 8): break
                duration, media = struct.unpack('>Qq' if wide else '>Ii', raw)
                if media >= 0:
                    mdhd_ts = timescale(child(track, b'mdia', b'mdhd'))
                    mvhd_ts = timescale(child(moov, b'mvhd'))
                    if mdhd_ts <= 0 or mvhd_ts <= 0: return None
                    return media, round(duration * mdhd_ts / mvhd_ts) or None
    stsd = child(track, b'mdia', b'minf', b'stbl', b'stsd')
    return (2112, None) if stsd and read(stsd, 12, 4) == b'mp4a' else None


def codec_trim(source):
    """(frames to skip, frames to keep or None for all the rest), at the source's rate, for Media Foundation to give what afconvert
    gives; None when they already match."""
    with open(source, 'rb') as f:
        if f.read(8)[4:] == b'ftyp': return mp4_trim(f, os.fstat(f.fileno()).st_size)
        f.seek(0); return mp3_trim(f)


def decoder(source, decoded, tmp):
    if sys.platform != 'win32': return ['/usr/bin/afconvert','-f','WAVE','-d','LEI16@48000','-c','2',str(source),str(decoded)]
    if source.suffix.lower() in ('.aif', '.aiff'): source = aiff_to_wav(source, Path(tmp)/'aiff.wav')
    trim = codec_trim(source)
    # A library path carries \\?\, which Media Foundation reads as a network path.
    return [native_library.path('music'), plain_path(source), plain_path(decoded)] + ([str(n) for n in trim if n is not None] if trim else [])


@contextlib.contextmanager
def decoded_music(source):
    """source as a 48 kHz 16-bit stereo WAV, gone when the context ends."""
    with tempfile.TemporaryDirectory(prefix='agentic-complex-bgm-') as tmp:
        decoded = Path(tmp)/'decoded.wav'
        result = subprocess.run(decoder(source, decoded, tmp), capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=120)
        # music-decode's exit code without Media Foundation.
        need(sys.platform != 'win32' or result.returncode != 3, 'music_decoder: '+result.stderr[-800:].strip())
        need(result.returncode == 0, f'music_unreadable: {source.name}: {result.stderr[-800:].strip()}')
        with wave.open(str(decoded),'rb') as audio:
            need(audio.getnchannels()==2 and audio.getframerate()==48000 and audio.getsampwidth()==2, 'unexpected_bgm_format')
            yield audio


def check_music(source):
    need(source.is_file() and not source.is_symlink(), 'music_unreadable: no file: '+plain_path(source))
    need(source.stat().st_size <= MAX_MUSIC_BYTES, f'music_too_large: {source.name}')
    with decoded_music(source): pass


def prepare_music(source, output, start, duration):
    """A negative start leads with -start seconds of silence."""
    need(math.isfinite(start), 'invalid_bgm_start')
    source = Path(source)
    with decoded_music(source) as audio:
        frames = max(1, math.ceil(duration*48000)); lead=min(frames, max(0, round(-start*48000)))
        audio.setpos(min(audio.getnframes(), max(0, round(start*48000))))
        raw=bytes(lead*4)+audio.readframes(frames-lead)
    missing=frames-len(raw)//4; raw+=bytes(missing*4)
    output.parent.mkdir(parents=True,exist_ok=True)
    output.unlink(missing_ok=True)  # in a stage it may be a link to the live package's file
    with wave.open(str(output),'wb') as audio:
        audio.setparams((2,2,48000,0,'NONE','not compressed')); audio.writeframes(raw)
    return dict(source=source.name, source_start_seconds=start, padded_frames=missing, frames=frames, sample_rate=48000)


def taken_names(package):
    names = {c['name'] for c in read_json(package.resolve(package.native_entry['actor_archive']))['clips']}
    for section in ('animation', 'interaction'):
        path = package.root/section/'actions.json'
        if path.is_file(): names |= {row['id'] for row in read_json(path)['actions']}
    return {name.casefold() for name in names}


def bake_motion(package, vmd_path, scratch, title=None, bgm=None, bgm_start=None, foot_ik=True, camera=None, progress=None,
                morph_vmd=None, identity=None):
    """What install_motion adds to package: the VMD on its rig, and in the directory scratch its music. identity names the clip
    imported_vmd_<identity> and the action mmd_<identity>; without it, a free slug of the VMD's file name."""
    import numpy as np
    from .mmd.io import last_frame
    from .mmd.skeleton import MmdSkeleton
    from .mmd.native_rig import NativeRig, package_humanoid
    from .mmd.rig_math import Retarget
    from .mmd.retarget import VmdToNative
    if identity is not None:clip_name('imported_vmd_'+identity)
    progress = progress or (lambda stage, fraction: None)
    progress('sample', 0)
    vmd=checked_vmd(vmd_path)
    extra_morph=checked_morph_vmd(morph_vmd) if morph_vmd else None
    camera_vmd=checked_camera_vmd(camera) if camera else None
    last=last_frame(vmd); need(0 < last <= MAX_SECONDS*FPS, 'motion_range_limit_360_seconds')
    if identity is None:
        taken=taken_names(package)
        identity=unique(slug(Path(vmd_path).stem,'vmd'),lambda s:('imported_vmd_'+s).casefold() in taken or ('mmd_'+s).casefold() in taken)
    music=None
    if bgm:
        # First: one that does not decode ends the import before the long part.
        music=dict(file=identity+'.wav',wav=Path(scratch)/(identity+'.wav'))
        music['info']=prepare_music(bgm,music['wav'],float(bgm_start or 0),last/FPS)
    frames=np.arange(last+1, dtype=float)
    sk=MmdSkeleton()
    ev=sk.evaluate_vmd(vmd, frames)
    progress('sample', 1); progress('retarget', 0)
    name='imported_vmd_'+identity; action='mmd_'+identity
    rig_doc,rig_package=package_rig(package); rig=NativeRig(rig_doc,package_humanoid(package))
    conv=VmdToNative(rig,Retarget,sk); bake=conv.bake(ev,foot_ik=foot_ik,progress=lambda fraction:progress('retarget',fraction))
    q,t=rig.unity_pose(bake['Q'],bake['T'])
    provenance=dict(vmd=Path(vmd_path).name,source_model='authored-standard-control-reference-v1',source_start_seconds=0.0,foot_ik=foot_ik,
                    rig_package=rig_package,coordinate_boundary='MMD mirrorZ -> calibrated RH -> Unity mirrorX')
    clip=dict(dance=True,name=name,action=action,title=title or Path(vmd_path).stem,trigger='导入 VMD · 手动播放',q=q,t=t,provenance=provenance,
              bgm=music)
    if camera_vmd:
        from .mmd import camera as mmd_camera
        sampled=mmd_camera.sample(camera_vmd.cameras,frames)
        source_origin=conv.src.positions(ev['wp'][:1],ev['wq'][:1])[0,conv.ret.si['Hips']]
        to_rig=dict(scale=float(conv.ret.scale),basis=conv.C.tolist(),source_origin=source_origin.tolist(),
                    rig_origin=conv.rig.rest[conv.rig.hips,:3,3].tolist(),unity_mirror='x')
        clip['camera']=mmd_camera.document(name,sampled,to_rig)
    warnings=[] if all(x.whole for x in (vmd,extra_morph,camera_vmd) if x) else ['vmd_tail']
    if vmd.morphs or extra_morph:
        from .mmd import morph
        clip['face'],full=face_clip(package,clip['title'],[morph.sampled(x.morphs,frames) for x in (vmd,extra_morph) if x],morph.load_slots())
        if full:warnings.append('face_budget')
    return dict(clip=clip,identity=identity,frames=last+1,camera=Path(camera).name if camera_vmd else None,warnings=warnings)


def install_motion(package, stage, baked):
    """Writes what bake_motion made into stage, package's overlay; returns the motion's report."""
    clip,identity=baked['clip'],baked['identity']; name,action,provenance,face=clip['name'],clip['action'],clip['provenance'],clip.get('face')
    def report(installed):
        [(metadata,music_info)]=installed
        return report_document(character=package.id,format='vmd',
            action=dict(id=action,clip=name,title=clip['title'],duration_s=metadata['length'],frames=len(clip['q']),has_bgm=music_info is not None),
            source=dict(name=provenance['vmd'],take=0,takes=1,frame_rate=float(FPS),frames=baked['frames'],zip=None,expressions=[]),
            tracks=dict(body=dict(retarget='mmd-vmd',unmapped=[],fingers='retargeted',foot_lock=provenance['foot_ik']),
                        face=dict(facial_animation=action,file='animation/face/'+name+'.json',mapping=face['mapping'],mapped=face['mapped'],unmapped=face['unmapped'],
                                  applied=True) if face else None,
                        camera=dict(file='animation/camera/'+name+'.json',source=baked['camera'],frames=clip['camera']['frames'],
                                    cuts=clip['camera']['cuts'],perspective=all(clip['camera']['perspective']),
                                    coordinate_boundary=provenance['coordinate_boundary'],applied=False) if baked['camera'] else None,
                        audio=audio_track(music_info,identity)),
            warnings=baked['warnings'])
    return install_clips(package,stage,[clip],'vmd-'+identity,report)


def import_motion(package, vmd_path, stage, progress=None, **options):
    """bake_motion and install_motion; progress(stage, fraction) is told sample, retarget and write."""
    progress = progress or (lambda stage, fraction: None)
    with tempfile.TemporaryDirectory(prefix='agentic-complex-bgm-') as scratch:
        baked=bake_motion(package,vmd_path,scratch,progress=progress,**options)
        progress('write', 0)
        document=install_motion(package,stage,baked)
    progress('write', 1)
    return document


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
    return read_json(controls),read_json(emotion),read_json(override) if override.is_file() else None,blink


def face_clip(package,title,sources,slots):
    """(clip['face'] or None when her face takes none of the names, whether it is over the clip limits) of sources, each
    {name: its weight at every frame}; slots: the slot of each known name."""
    import numpy as np
    from .mmd import morph
    inputs=package_face(package)
    if not inputs:return None,False
    mapping=morph.resolve(*inputs,slots)
    names=set().union(*sources); mapped=sorted(names&mapping.keys()); dense={}
    if not mapped:return None,False
    for tracks in sources:
        for k,arr in morph.bake(tracks,mapping).items():dense[k]=np.clip(dense[k]+arr,0,1) if k in dense else arr
    result=morph.budgeted(dense)
    if result is None:return None,True
    curves,_=result; frames=len(next(iter(dense.values())))
    blink=any(slots.get(x) in ('blink','blink_l','blink_r') for x in mapped)
    return dict(document=morph.clip_document(title,(frames-1)/morph.FPS,curves,blink),mapped=mapped,unmapped=sorted(names-mapping.keys()),
                mapping='package' if inputs[2] is not None else 'default'),False


def load_media(root,pack):
    # A package whose last track was removed still ships the old document; pack no longer lists it.
    return read_json(root/'animation/motion-media.json') if pack_rows.listed(pack,'animation','motion-media.json') else \
        dict(schema='endfield-motion-media/v1',tracks=[])


def set_audio(track,file):
    track.update(audio=dict(file=file),sample_rate=48000,channels=2)


def finish_media(media):
    """v1 readers do not know a track's face or camera."""
    if any('face' in x or 'camera' in x for x in media['tracks']):media['schema']='endfield-motion-media/v2'


def install_clips(package,stage,clips,report_name,report):
    """Add each clip to package's archive, palette and action menu in stage; returns the document report([(metadata, music info)])
    gives, also written to provenance/<report_name>.json.

    A clip holds name, action, title, trigger, q/t in Unity coordinates (F×N×4, F×N×3), provenance, bgm (None, source/start/file, or file with prepare_music's wav and info),
    and optionally face, camera and dance (the stage preview plays it)."""
    from .mmd.native_rig import package_humanoid
    root,stage=package.root,Path(stage)
    humanoid=package_humanoid(package)
    archive_name,pack_name=package.native_entry['actor_archive']['file'],package.native_entry['presentation']['file']
    rig_doc=read_json(root/read_json(root/archive_name)['rig']['file'])
    pack=read_json(root/pack_name)
    palette_name=pack_rows.single(pack,'animation','palette_contract'); palette=read_json(pack_rows.resolve(root,palette_name))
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
        change('interaction/motion-metadata.json',lambda d:d['clips'].update({name:dict(stance_start=stance_start,stance_end=stance_end)}))
        change('interaction/blend-times.json',lambda d:d['clips'].update({name:dict(blend_in_s=0 if bgm else .25)}))
        music_info=None;face=clip.get('face')
        if face:
            face_name='animation/face/'+name+'.json';write_json(stage/face_name,face['document'])
            library_path=root/'animation/facial-animations.json'
            library=read_json(library_path) if library_path.is_file() else dict(schema='endfield-runtime-facial-library/v1',
                character=pack['id'],clips=[])
            library['clips'].append(dict(id=action,name=clip['title'],duration=metadata['length'],animation=dict(file=face_name),motion_only=True))
            write_json(stage/'animation/facial-animations.json',library);listed('facial-animations.json')
        camera=clip.get('camera')
        if camera:
            camera_name='animation/camera/'+name+'.json';write_json(stage/camera_name,camera)
        if bgm or face or camera or clip.get('dance'):
            media=load_media(root,pack)
            track=dict(action=action,clip=name,length=metadata['length'])
            if bgm:
                music='animation/music/'+bgm['file']
                if 'wav' in bgm:
                    music_info=bgm['info'];(stage/music).parent.mkdir(parents=True,exist_ok=True);shutil.move(bgm['wav'],stage/music)
                else:music_info=prepare_music(bgm['source'],stage/music,bgm['start'],metadata['length'])
                set_audio(track,music)
            if face:track['face']=dict(facial_animation=action)
            if camera:track['camera']=dict(file=camera_name)
            media['tracks'].append(track);finish_media(media)
            write_json(stage/'animation/motion-media.json',media);listed('motion-media.json')
        installed.append((metadata,music_info))
    write_json(stage/palette_name,palette)
    if (root/'animation'/GRAPH).is_file():
        # From the old graph's poses, as motion_import.edit does; the new clips are unmeasured.
        write_graph(stage,pack_graph(package.id,root/pack_name,root/archive_name,previous=read_json(root/'animation'/GRAPH)))
    write_json(stage/pack_name,pack)
    document=report(installed)
    write_json(stage/'provenance'/(report_name+'.json'),document)
    return document
