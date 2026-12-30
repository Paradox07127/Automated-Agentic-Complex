/** Reports as the shell sends them (app/electron/src/common/report.ts). */
export const FAKE_REPORTS = [
  { at: '2026-12-30T09:12:00.000Z', report: { schema: 1, build: '0.3.3-20261230.90000+c1bba32e90', os: 'mac 27.3', component: 'agentd', code: 'internal_error',
    cause: 'internal', operation: 'GET /state', errors: [{ type: 'KeyError', at: ['daemon/line.py:437:19', 'api/handler.py:231:13'] }], count: '2-9' } },
  { at: '2026-12-29T20:40:00.000Z', report: { schema: 1, build: '0.3.3-20261229.35425+9f0c2ab41d', os: 'mac 27.3', component: 'host', code: 'host_exit',
    cause: 'crashed', errors: [{ type: 'SIGSEGV', at: ['outside', 'AgenticComplexMetalAvatar+0x1a2b4c'] }], exit: 'SIGSEGV', count: '1',
    machine: { cpu: 'apple m3 pro', gpu: 'apple', ram: 36 }, memory: { free: '15-40', app: '10-25', held: '0-10' }, up: '10-60' } },
];
