"""FAH hands behind the instant (InstantHMR) body, with fake FAH / torch modules instead of the real models."""
import io
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest import mock

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from mocap import backend_gemx_fah, backend_instant  # noqa: E402
from mocap.backend_gemx_fah import GemxFahBackend  # noqa: E402
from mocap.backend_instant import InstantHmrBackend  # noqa: E402
from mocap.server import BackendRouter  # noqa: E402

FRAMES = 3


def _hand(seed, is_right, score):
    rng = np.random.default_rng(seed)
    return {'is_right': is_right, 'score': score, 'joints3d': rng.normal(size=(21, 3)).astype(np.float32) * 0.05 + [0.1, 0.2, 0.6]}


# frame 0: both hands and a weaker second right candidate; frame 1: no hands; frame 2: right only
HANDS = [
    [_hand(1, False, 0.9), _hand(2, True, 0.4), _hand(3, True, 0.8)],
    [],
    [_hand(4, True, 0.7)],
]


class FakeFahModel:
    def __init__(self, args):
        self.args = args
        self.calls = 0
        self.method = types.SimpleNamespace(est=types.SimpleNamespace(model=types.SimpleNamespace(
            keypoint_head=types.SimpleNamespace(dense_vidx=object()))))

    def __call__(self, bgr):
        self.calls += 1
        return HANDS[self.calls - 1]


def _fake_modules(cuda=False, mps=True):
    torch = mock.MagicMock()
    torch.cuda.is_available.return_value = cuda
    torch.backends.mps.is_available.return_value = mps
    fah = types.ModuleType('fah')
    fah.models = []

    def load(model, mode='image', **kwargs):
        m = FakeFahModel({'pose_coreml': 'x'} if kwargs.get('coreml') else {})
        fah.models.append(m)
        return m
    fah.load = mock.Mock(side_effect=load)
    api = types.ModuleType('fah.api')

    def coreml_paths(model='fah', weights='', parts=True):
        d = Path(weights) / 'coreml'
        return str(d / f'{model}-pose.mlpackage'), str(d / 'detector-640.mlpackage')
    api.coreml_paths = coreml_paths
    fah.api = api
    return {'torch': torch, 'fah': fah, 'fah.api': api}


def _weights(root, *, fah=True, coreml=False, gemx=False):
    root = Path(root)
    files = []
    if fah:
        files += ['fah/fah/model.pt', 'fah/fah/config.json', 'sam-3d-body-dinov3/model_config.yaml']
    if gemx:
        files += ['gemx/body_s240000.ckpt']
    for rel in files:
        (root / rel).parent.mkdir(parents=True, exist_ok=True)
        (root / rel).write_bytes(b'')
    if coreml:
        (root / 'fah/coreml/fah-pose.mlpackage').mkdir(parents=True)
        (root / 'fah/coreml/detector-640.mlpackage').mkdir(parents=True)
    return root


def _frames():
    return [np.zeros((48, 64, 3), dtype=np.uint8) for _ in range(FRAMES)]


def _instant(weights_dir):
    be = InstantHmrBackend(weights_dir=weights_dir)
    hmr = types.SimpleNamespace(
        focal_px=lambda h, w: 100.0,
        _estimate_fit=lambda rgb, boxes, focal: {'mhr_params': np.zeros((1, 4)), 'shape_params': np.zeros((1, 4)),
                                                 'cam_trans': np.zeros((1, 3))},
        body=types.SimpleNamespace(run=lambda names, feeds, opts: [np.zeros((1, 70, 3), dtype=np.float32)]),
    )
    be._hmr = hmr
    be._detect_person = lambda bgr: np.array([0.0, 0.0, 64.0, 48.0])
    be._pose_filter_cls = lambda kind: (lambda boxes, params, t: params)
    be._loaded = True
    return be


def _run_instant(weights_dir, modules, **kwargs):
    be = _instant(weights_dir)
    with mock.patch.dict(sys.modules, modules), mock.patch.object(backend_instant, '_decode_video_frames', lambda *a, **k: _frames()):
        res = be.analyze('clip.mp4', include_face=False, **kwargs)
    return be, np.load(io.BytesIO(res['npz']), allow_pickle=False)


class InstantFahHandsTests(unittest.TestCase):
    def test_instant_and_gemx_fah_npz_mark_the_frames_with_fah_hands(self):
        modules = _fake_modules()
        with tempfile.TemporaryDirectory() as tmp:
            _, npz = _run_instant(_weights(tmp), modules)

            gx = GemxFahBackend(weights_dir=_weights(tmp, gemx=True))
            gx._loaded = True
            gx._torch = mock.MagicMock()
            gx._detector = types.SimpleNamespace(detect=lambda bgr: (np.zeros((0, 4)), np.zeros(0)))
            joints = types.SimpleNamespace(detach=lambda: types.SimpleNamespace(cpu=lambda: types.SimpleNamespace(
                numpy=lambda: np.zeros((77, 3), dtype=np.float32))))
            gx._predictor = types.SimpleNamespace(predict=lambda rgb, boxes: types.SimpleNamespace(joints_camera=[joints]))
            gx._fah_model = FakeFahModel({})
            with mock.patch.object(backend_gemx_fah, '_decode_video_frames', lambda *a, **k: _frames()):
                gnpz = np.load(io.BytesIO(gx.analyze('clip.mp4', include_face=False)['npz']), allow_pickle=False)

        for fmt, z in (('mhr70', npz), ('soma77', gnpz)):
            with self.subTest(fmt=fmt):
                self.assertEqual(str(z['format'].item()), fmt)
                np.testing.assert_array_equal(z['hands_valid'], [[True, True], [False, False], [False, True]])
                for key in ('hands_left', 'hands_right'):
                    self.assertEqual((z[key].shape, z[key].dtype), ((FRAMES, 21, 3), np.float32))
                    np.testing.assert_array_equal(z[key][:, 0], 0)  # relative to the wrist

    def test_without_fah_weights_the_npz_keeps_only_mhr70_fingers(self):
        modules = _fake_modules()
        with tempfile.TemporaryDirectory() as tmp:
            _, npz = _run_instant(_weights(tmp, fah=False), modules)
        for key in ('hands_left', 'hands_right', 'hands_valid'):
            self.assertNotIn(key, npz)
        modules['fah'].load.assert_not_called()

    def test_include_hands_false_never_runs_fah(self):
        modules = _fake_modules()
        with tempfile.TemporaryDirectory() as tmp:
            _, npz = _run_instant(_weights(tmp), modules, include_hands=False)
        self.assertNotIn('hands_left', npz)
        modules['fah'].load.assert_not_called()

    def test_fah_device_prefers_core_ml_then_mps_then_cuda_or_cpu(self):
        cases = (
            (dict(cuda=False, mps=True), True, ('mps', True), 'coreml'),
            (dict(cuda=False, mps=True), False, ('mps', False), 'mps'),
            (dict(cuda=True, mps=False), False, ('cuda', False), 'cuda'),
            (dict(cuda=False, mps=False), False, ('cpu', False), 'cpu'),
        )
        for gpus, coreml, (device, use_coreml), label in cases:
            with self.subTest(gpus=gpus, coreml=coreml):
                modules = _fake_modules(**gpus)
                with tempfile.TemporaryDirectory() as tmp:
                    be, _ = _run_instant(_weights(tmp, coreml=coreml), modules)
                kwargs = modules['fah'].load.call_args.kwargs
                self.assertEqual((kwargs['device'], kwargs['coreml']), (device, use_coreml))
                self.assertEqual(kwargs['mesh'], 'none')
                self.assertIsNone(modules['fah'].models[0].method.est.model.keypoint_head.dense_vidx)
                self.assertEqual(be.hands_device, label)

    def test_device_cpu_keeps_fah_on_the_cpu(self):
        modules = _fake_modules(mps=True)
        with tempfile.TemporaryDirectory() as tmp:
            be = _instant(_weights(tmp, coreml=True))
            be.device_pref = 'cpu'
            with mock.patch.dict(sys.modules, modules), mock.patch.object(backend_instant, '_decode_video_frames', lambda *a, **k: _frames()):
                be.analyze('clip.mp4', include_face=False)
        kwargs = modules['fah'].load.call_args.kwargs
        self.assertEqual((kwargs['device'], kwargs['coreml']), ('cpu', False))

    def test_health_reports_whether_the_hand_model_is_ready(self):
        with tempfile.TemporaryDirectory() as tmp:
            ready = BackendRouter(mode='instant', weights_dir=_weights(tmp)).health()
        with tempfile.TemporaryDirectory() as tmp:
            missing = BackendRouter(mode='instant', weights_dir=tmp).health()
        self.assertIs(ready['hands_ready'], True)
        self.assertIs(missing['hands_ready'], False)


class GemxFahDeviceTests(unittest.TestCase):
    def test_gemx_body_takes_cuda_or_the_cpu_while_fah_takes_core_ml_and_device_cpu_holds_both(self):
        cases = (
            (dict(cuda=False, mps=True), 'cuda', 'cpu', ('mps', True)),
            (dict(cuda=True, mps=False), 'cuda', 'cuda', ('cuda', False)),
            (dict(cuda=True, mps=False), 'cpu', 'cpu', ('cpu', False)),
        )
        for gpus, device, body, fah in cases:
            with self.subTest(gpus=gpus, device=device):
                modules = _fake_modules(**gpus)
                predictor = mock.Mock()
                modules.update({
                    'gem': types.ModuleType('gem'), 'gem.common': types.ModuleType('gem.common'),
                    'gem.common.detectors': types.SimpleNamespace(YOLOXONNX=mock.Mock()),
                    'gem.pose': types.ModuleType('gem.pose'),
                    'gem.pose.api': types.SimpleNamespace(body_config=mock.Mock(), load_pose_predictor=predictor),
                })
                with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(sys.modules, modules):
                    gx = GemxFahBackend(weights_dir=_weights(tmp, coreml=True, gemx=True), device=device)
                    gx._ensure_loaded()
                self.assertEqual(predictor.call_args.kwargs['device'], body)
                kwargs = modules['fah'].load.call_args.kwargs
                self.assertEqual((kwargs['device'], kwargs['coreml']), fah)
                self.assertEqual(gx.device, body)


if __name__ == '__main__':
    unittest.main()
