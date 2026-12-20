import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BridgeFailure } from '../src/common/bridge.ts';
import { mmdPlanArg, scannedMmd } from '../src/common/imports.ts';

const bridgeFailure = (code: string, detail: string) => (e: unknown) => e instanceof BridgeFailure && e.code === code && e.detail === detail;

const SCAN_LINE = {
  ok: true, title: 'サンプルダンス', root: '/u/scan-1',
  bodies: [{ path: '/u/scan-1/a.vmd', name: 'a.vmd', label: 'SampleDancerA', model: 'サンプルモデルA ver1.20', duration_s: 223.33, place_frame: -19,
    has_morph: true }],
  faces: [{ path: '/u/scan-1/lip.vmd', name: 'lip.vmd', duration_s: 210, morphs: 5 }],
  cameras: [{ path: '/u/scan-1/cam.vmd', name: 'cam.vmd', duration_s: 223, place_frame: null }],
  audio: [{ path: '/u/scan-1/inst.wav', name: 'inst.wav' }],
  ignored: [{ name: 'Readme.txt', reason: 'not_motion' }],
  suggested: { body: 0, face: null, camera: 0, audio: 0, bgm_start_s: -0.633 },
};

test('mmd.importScan\'s plan: indices into the scan, 1–64-character titles, a finite offset; anything else is bad_args', () => {
  const scan = scannedMmd(JSON.stringify({ ...SCAN_LINE, bodies: [SCAN_LINE.bodies[0], { ...SCAN_LINE.bodies[0], name: 'b.vmd' }] }));
  const plan = { token: 't', items: [{ body: 1, title: ' サンプル · B ' }], face: 0, camera: null, audio: 0, bgmStartS: -0.633, project: 'サンプル' };
  assert.deepEqual(mmdPlanArg(plan, scan), { ...plan, items: [{ body: 1, title: 'サンプル · B' }] });
  const bad = bridgeFailure('bad_args', 'mmd.importScan');
  for (const p of [null, { ...plan, items: [] }, { ...plan, items: [{ body: 2, title: 'x' }] }, { ...plan, items: [{ body: 0, title: ' ' }] },
    { ...plan, items: [{ body: 0, title: 'x' }, { body: 0, title: 'y' }] }, { ...plan, face: 1 }, { ...plan, camera: -1 },
    { ...plan, audio: 0.5 }, { ...plan, bgmStartS: Number.NaN }, { ...plan, bgmStartS: '1' }, { ...plan, project: 3 }, { ...plan, token: 1 }]) {
    assert.throws(() => mmdPlanArg(p, scan), bad, JSON.stringify(p));
  }
});
