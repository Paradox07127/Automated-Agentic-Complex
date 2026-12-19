"""Unit tests for parser bounds, finiteness, and resource-limit hardening."""
import base64
import io
import json
import math
from pathlib import Path
import struct
import sys
import tempfile
import unittest
from unittest import mock
import zipfile

import numpy as np

AGENTD = Path(__file__).resolve().parents[1]
REPO = AGENTD.parents[1]
sys.path[:0] = [str(AGENTD), str(REPO / 'characters'), str(REPO / 'characters/packaging')]

from agentic_complex_build import eff_mod, import_vmd, mocap_retarget
from agentic_complex_build.mmd.io import BoneKey, MorphKey, Vmd, write_vmd
from agentic_complex_build.motion_import import gltf
import motion_tool


def _mp4_box(kind, payload):
    return struct.pack('>I4s', 8 + len(payload), kind) + payload


class GltfHardeningTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def test_aggregate_max_bytes_across_data_uris_and_external_buffers(self):
        payload = base64.b64encode(b'\x00' * 40).decode('ascii')
        doc = {
            'asset': {'version': '2.0'},
            'buffers': [
                {'byteLength': 40, 'uri': 'data:application/octet-stream;base64,' + payload},
                {'byteLength': 40, 'uri': 'data:application/octet-stream;base64,' + payload},
            ],
        }
        path = self.root / 'data_uris.gltf'
        path.write_text(json.dumps(doc), encoding='utf-8')
        with mock.patch.object(gltf, 'MAX_BYTES', 64):
            with self.assertRaisesRegex(ValueError, r'^bad_source: file_size$'):
                gltf.read(path)

        (self.root / 'a.bin').write_bytes(b'\x00' * 40)
        (self.root / 'b.bin').write_bytes(b'\x00' * 40)
        ext_doc = {
            'asset': {'version': '2.0'},
            'buffers': [
                {'byteLength': 40, 'uri': 'a.bin'},
                {'byteLength': 40, 'uri': 'b.bin'},
            ],
        }
        ext_path = self.root / 'ext.gltf'
        ext_path.write_text(json.dumps(ext_doc), encoding='utf-8')
        with mock.patch.object(gltf, 'MAX_BYTES', 64):
            with self.assertRaisesRegex(ValueError, r'^bad_source: file_size$'):
                gltf.read(ext_path)

    def test_json_rejects_nan_and_infinity(self):
        for token in ('NaN', 'Infinity', '-Infinity'):
            with self.subTest(token=token):
                path = self.root / f'{token}.gltf'
                path.write_text(f'{{"asset": {{"version": "2.0"}}, "nodes": [{{"translation": [{token}, 0, 0]}}]}}',
                                encoding='utf-8')
                with self.assertRaisesRegex(ValueError, r'^bad_source: json$'):
                    gltf.read(path)

    def test_accessor_bounds_and_omitted_buffer_view_caps(self):
        doc_huge = {'accessors': [{'componentType': 5126, 'type': 'VEC4', 'count': 10_000_000}]}
        with mock.patch.object(gltf, 'MAX_BYTES', 1024):
            with self.assertRaisesRegex(ValueError, r'^bad_source: accessor$'):
                gltf.accessor(doc_huge, [], 0)

        doc_neg = {'accessors': [{'componentType': 5126, 'type': 'SCALAR', 'count': -1}]}
        with self.assertRaisesRegex(ValueError, r'^bad_source: accessor$'):
            gltf.accessor(doc_neg, [], 0)

        buf = struct.pack('<4f', 0.0, 1.0, 2.0, 3.0)
        bad_cases = [
            ({'buffer': 0, 'byteOffset': -4, 'byteLength': 16}, {'bufferView': 0, 'componentType': 5126, 'type': 'SCALAR', 'count': 1}),
            ({'buffer': 0, 'byteOffset': 0, 'byteLength': -4}, {'bufferView': 0, 'componentType': 5126, 'type': 'SCALAR', 'count': 1}),
            ({'buffer': 0, 'byteOffset': 0, 'byteLength': 16}, {'bufferView': 0, 'byteOffset': -4, 'componentType': 5126, 'type': 'SCALAR', 'count': 1}),
            ({'buffer': 0, 'byteOffset': 0, 'byteLength': 16, 'byteStride': -4}, {'bufferView': 0, 'componentType': 5126, 'type': 'SCALAR', 'count': 1}),
            ({'buffer': 0, 'byteOffset': 0, 'byteLength': 16, 'byteStride': 0}, {'bufferView': 0, 'componentType': 5126, 'type': 'SCALAR', 'count': 10}),
        ]
        for view, acc in bad_cases:
            with self.subTest(view=view, acc=acc):
                doc = {'bufferViews': [view], 'accessors': [acc]}
                with self.assertRaisesRegex(ValueError, r'^bad_source: accessor$'):
                    gltf.accessor(doc, [buf], 0)

    def test_nonfinite_keys_zero_scale_zero_quat_and_bad_children(self):
        # Non-finite key timestamps in binary float32 buffer.
        buf = struct.pack('<2f6f', 0.0, float('nan'), 0.0, 0.0, 0.0, 1.0, 0.0, 0.0)
        doc = {
            'nodes': [{'name': 'Hips'}],
            'bufferViews': [
                {'buffer': 0, 'byteOffset': 0, 'byteLength': 8},
                {'buffer': 0, 'byteOffset': 8, 'byteLength': 24},
            ],
            'accessors': [
                {'bufferView': 0, 'componentType': 5126, 'type': 'SCALAR', 'count': 2, 'min': [0.0], 'max': [1.0]},
                {'bufferView': 1, 'componentType': 5126, 'type': 'VEC3', 'count': 2},
            ],
            'animations': [{
                'samplers': [{'input': 0, 'output': 1}],
                'channels': [{'sampler': 0, 'target': {'node': 0, 'path': 'translation'}}],
            }],
        }
        with self.assertRaisesRegex(ValueError, r'^bad_source: (accessor|sampler)$'):
            gltf.sample(doc, [buf], 0)

        # Non-finite min/max in _span.
        bad_span = {
            'accessors': [{'min': [float('nan')], 'max': [1.0]}],
            'animations': [{'samplers': [{'input': 0}]}],
        }
        with self.assertRaisesRegex(ValueError, r'^bad_source: sampler$'):
            gltf.animations(bad_span)

        # Zero scale in node matrix.
        zero_scale_matrix = [0.0] * 15 + [1.0]
        with self.assertRaisesRegex(ValueError, r'^bad_source: node_transform$'):
            gltf._rest({'matrix': zero_scale_matrix})

        # Zero-norm quaternion in _rest, _quat_matrix, _slerp, and CUBICSPLINE _interpolate.
        with self.assertRaisesRegex(ValueError, r'^bad_source: node_transform$'):
            gltf._rest({'rotation': [0.0, 0.0, 0.0, 0.0]})
        with self.assertRaisesRegex(ValueError, r'^bad_source: rotation$'):
            gltf._quat_matrix(np.zeros((1, 4)))
        with self.assertRaisesRegex(ValueError, r'^bad_source: rotation$'):
            gltf._slerp(np.zeros((1, 4)), np.array([[0.0, 0.0, 0.0, 1.0]]), np.array([[0.5]]))
        zero_cubic = np.zeros((2, 3, 4))
        with self.assertRaisesRegex(ValueError, r'^bad_source: rotation$'):
            gltf._interpolate(np.array([0.0, 1.0]), zero_cubic, np.array([0.5]), 'CUBICSPLINE', True)

        # Out-of-bounds children in hierarchy.
        for bad_child in (-1, 2, True):
            with self.subTest(bad_child=bad_child):
                with self.assertRaisesRegex(ValueError, r'^bad_source: hierarchy$'):
                    gltf.parents({'nodes': [{'name': 'Root', 'children': [bad_child]}]})


class EffModHardeningTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def test_rejects_out_of_range_stream_and_negative_bounds(self):
        base_channel = {'stream': 0, 'offset': 0, 'format': 0, 'dimension': 3}

        for bad_stream in (-1, eff_mod.MAX_STREAMS, 10_000_000):
            with self.subTest(bad_stream=bad_stream):
                vd = {'m_VertexCount': 1, 'm_DataSize': b'\x00' * 16,
                      'm_Channels': [{**base_channel, 'stream': bad_stream}]}
                with self.assertRaises(eff_mod.Malformed):
                    eff_mod.vertex_channels(vd)

        with self.assertRaises(eff_mod.Malformed):
            eff_mod.vertex_channels({'m_VertexCount': -1, 'm_DataSize': b'\x00' * 16, 'm_Channels': [base_channel]})

        with self.assertRaises(eff_mod.Malformed):
            eff_mod.vertex_channels({'m_VertexCount': 1, 'm_DataSize': b'\x00' * 16,
                                     'm_Channels': [{**base_channel, 'offset': -4}]})

        mesh = {'m_IndexFormat': 0, 'm_IndexBuffer': b'\x00' * 12,
                'm_SubMeshes': [{'topology': 0, 'firstByte': -2, 'indexCount': 3, 'baseVertex': 0}]}
        with self.assertRaises(eff_mod.Malformed):
            eff_mod.submesh_indices(mesh, 3)

        mesh_neg_count = {'m_IndexFormat': 0, 'm_IndexBuffer': b'\x00' * 12,
                          'm_SubMeshes': [{'topology': 0, 'firstByte': 0, 'indexCount': -3, 'baseVertex': 0}]}
        with self.assertRaises(eff_mod.Malformed):
            eff_mod.submesh_indices(mesh_neg_count, 3)

    def test_load_eff_enforces_aggregate_max_total_bytes(self):
        (self.root / 'meshes').mkdir()
        (self.root / 'textures').mkdir()
        (self.root / 'materials').mkdir()
        (self.root / 'meshes/a.effres').write_bytes(b'x' * 50)
        (self.root / 'textures/t.effres').write_bytes(b'x' * 50)
        (self.root / 'textures/t.dds').write_bytes(b'x' * 50)
        (self.root / 'materials/m.effres').write_bytes(b'x' * 50)
        (self.root / 'mod.ini').write_text(
            '[Mod]\nformat=3\nid=test_mod\n'
            '[Mesh_Body]\npath=meshes/a.effres\n'
            '[TextureSkin]\npath=textures/t.effres\ndds=textures/t.dds\n'
            '[MaterialBody]\npath=materials/m.effres\nsource.asset=M_body\ntexture._BaseMap=TextureSkin\n'
            '[PartBody]\nmesh=Mesh_Body\nmaterial=MaterialBody\nvisible=true\n',
            encoding='utf-8',
        )
        with mock.patch.object(eff_mod, 'MAX_TOTAL_BYTES', 120):
            with self.assertRaisesRegex(ValueError, r'^mod_too_large$'):
                eff_mod.load_eff(self.root)


class MocapNpzHardeningTests(unittest.TestCase):
    def test_rejects_excessive_members_and_zip_bomb(self):
        buf_many = io.BytesIO()
        with zipfile.ZipFile(buf_many, 'w', compression=zipfile.ZIP_DEFLATED) as zf:
            for i in range(mocap_retarget.MAX_NPZ_MEMBERS + 1):
                zf.writestr(f'arr_{i}.npy', b'\x00')
        with self.assertRaisesRegex(ValueError, r'^invalid_mocap_npz_members$'):
            mocap_retarget._check_npz_bytes(buf_many.getvalue())

        buf_bomb = io.BytesIO()
        with zipfile.ZipFile(buf_bomb, 'w', compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr('joints3d.npy', b'\x00' * 100_000)
        compressed = buf_bomb.getvalue()
        self.assertLess(len(compressed), 1024)
        with mock.patch.object(mocap_retarget, 'MAX_NPZ_UNCOMPRESSED_BYTES', 4096):
            with self.assertRaisesRegex(ValueError, r'^mocap_npz_too_large$'):
                mocap_retarget._check_npz_bytes(compressed)

        with self.assertRaisesRegex(ValueError, r'^invalid_mocap_npz$'):
            mocap_retarget._check_npz_bytes(b'not a zip archive')


class VmdAndMediaHardeningTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def test_checked_vmd_rejects_nonfinite_morph_weights(self):
        for bad_weight in (float('nan'), float('inf'), float('-inf')):
            with self.subTest(bad_weight=bad_weight):
                path = self.root / 'morph_nan.vmd'
                write_vmd(Vmd(
                    bones=[BoneKey('上半身', 0, (0, 0, 0), (0, 0, 0, 1)),
                           BoneKey('上半身', 10, (0, 0, 0), (0, 0, 0, 1))],
                    morphs=[MorphKey('あ', 0, bad_weight)],
                ), path)
                with self.assertRaisesRegex(ValueError, r'invalid_vmd_morph'):
                    import_vmd.checked_vmd(path)

    def test_aiff_extended_float_rejects_0x7fff_and_overflow_with_value_error(self):
        for exp, mant in ((0x7FFF, 0), (0x7FFF, 1 << 63), (0x7FFF, (1 << 63) | 1), (0x7FFE, 1 << 63)):
            with self.subTest(exp=hex(exp), mant=hex(mant)):
                raw = struct.pack('>HQ', exp, mant)
                with self.assertRaisesRegex(ValueError, r'^bgm_unsupported_format: AIFF sample rate$'):
                    import_vmd.extended_float(raw)

        # End-to-end aiff_to_wav with 0x7FFF exponent raises ValueError, never OverflowError.
        aiff = self.root / 'inf_rate.aiff'
        comm = struct.pack('>hIhHQ', 1, 1, 16, 0x7FFF, 1 << 63)
        ssnd = struct.pack('>II', 0, 0) + b'\x00\x00'
        body = b'AIFF' + b'COMM' + struct.pack('>I', len(comm)) + comm + b'SSND' + struct.pack('>I', len(ssnd)) + ssnd
        aiff.write_bytes(b'FORM' + struct.pack('>I', len(body)) + body)
        with self.assertRaisesRegex(ValueError, r'^bgm_unsupported_format: AIFF sample rate$'):
            import_vmd.aiff_to_wav(aiff, self.root / 'out.wav')

    def test_mp4_trim_guards_timescale_zero_short_data_box_and_huge_elst_count(self):
        def make_mp4(*, mvhd_ts=1000, mdhd_ts=48000, elst_payload=None, data_payload=None):
            mvhd = _mp4_box(b'mvhd', b'\x00' * 12 + struct.pack('>I', mvhd_ts) + b'\x00' * 8)
            hdlr = _mp4_box(b'hdlr', b'\x00' * 8 + b'soun' + b'\x00' * 12)
            mdhd = _mp4_box(b'mdhd', b'\x00' * 12 + struct.pack('>I', mdhd_ts) + b'\x00' * 8)
            mdia = _mp4_box(b'mdia', mdhd + hdlr)
            trak_body = mdia
            if elst_payload is not None:
                trak_body += _mp4_box(b'edts', _mp4_box(b'elst', elst_payload))
            moov_body = mvhd + _mp4_box(b'trak', trak_body)
            if data_payload is not None:
                name = _mp4_box(b'name', b'\x00\x00\x00\x00iTunSMPB')
                data = _mp4_box(b'data', data_payload)
                ilst = _mp4_box(b'ilst', _mp4_box(b'----', name + data))
                meta = _mp4_box(b'meta', b'\x00\x00\x00\x00' + ilst)
                moov_body += _mp4_box(b'udta', meta)
            return _mp4_box(b'ftyp', b'M4A \x00\x00\x00\x00') + _mp4_box(b'moov', moov_body)

        # timescale == 0 in mvhd must return None without ZeroDivisionError.
        elst_one = struct.pack('>II', 0, 1) + struct.pack('>Iihh', 1000, 0, 1, 0)
        mp4_zero_ts = make_mp4(mvhd_ts=0, mdhd_ts=48000, elst_payload=elst_one)
        self.assertIsNone(import_vmd.mp4_trim(io.BytesIO(mp4_zero_ts), len(mp4_zero_ts)))

        # Short data box (< 8 bytes payload) must not attempt f.read(negative).
        mp4_short_data = make_mp4(data_payload=b'\x00\x01\x02')
        self.assertIsNone(import_vmd.mp4_trim(io.BytesIO(mp4_short_data), len(mp4_short_data)))

        # Huge elst count must terminate immediately without hanging or crashing.
        elst_huge = struct.pack('>II', 0, 0xFFFFFFFF)
        mp4_huge_elst = make_mp4(elst_payload=elst_huge)
        self.assertIsNone(import_vmd.mp4_trim(io.BytesIO(mp4_huge_elst), len(mp4_huge_elst)))

    def test_motion_tool_vmd_info_rejects_truncated_ik_and_oversized_counts(self):
        # Valid VMD with bones, morphs, and empty sections succeeds.
        good_path = self.root / 'good.vmd'
        write_vmd(Vmd(
            model='ModelA',
            bones=[BoneKey('上半身', 0, (0, 0, 0), (0, 0, 0, 1)),
                   BoneKey('上半身', 15, (0, 0, 0), (0, 0, 0, 1))],
            morphs=[MorphKey('あ', 5, 0.5)],
        ), good_path)
        info = motion_tool.vmd_info(good_path)
        self.assertEqual(info, dict(bones=2, cameras=0, morphs=1, model='ModelA', frames=15))

        # Truncated IK section previously triggered uncaught IndexError in mmd.io.parse_vmd.
        header = b'Vocaloid Motion Data 0002' + b'\x00' * 25
        empty_five = struct.pack('<5I', 0, 0, 0, 0, 0)
        truncated_ik = struct.pack('<I', 1) + struct.pack('<IBI', 0, 1, 1) + b'IKBone'  # < 21 bytes
        bad_ik = self.root / 'truncated_ik.vmd'
        bad_ik.write_bytes(header + empty_five + truncated_ik)
        with self.assertRaises(ValueError):
            motion_tool.vmd_info(bad_ik)

        # Huge bone record count is rejected cleanly.
        bad_count = self.root / 'huge_count.vmd'
        bad_count.write_bytes(header + struct.pack('<I', 0xFFFFFFFF))
        with self.assertRaises(ValueError):
            motion_tool.vmd_info(bad_count)


if __name__ == '__main__':
    unittest.main()
