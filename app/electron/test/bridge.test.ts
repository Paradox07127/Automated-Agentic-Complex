import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BridgeFailure, handle, type Handler, type Surface } from '../src/common/bridge.ts';
import { i18n, setCharacterGender } from '../src/common/i18n.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { opFailureRecord } from '../src/main/preview/controller.ts';

const page = { mainFrame: true, origin: ORIGIN };

test('only the main frame of our own pages reaches an op, and only an op of its surface', () => {
  const ran: string[] = [];
  const handlers = new Map<string, Handler>(['app.info', 'stack.decide', 'settings.save'].map((op) => [op, () => ran.push(op)]));
  const code = (surface: Surface, sender: typeof page, message: unknown) => {
    const reply = handle(surface, sender, message, handlers);
    return 'ok' in reply && !reply.ok ? reply.error.code : 'ran';
  };
  assert.equal(code('main', { mainFrame: false, origin: ORIGIN }, { op: 'app.info', args: [] }), 'forbidden_frame');
  assert.equal(code('main', { mainFrame: true, origin: 'https://example.com' }, { op: 'app.info', args: [] }), 'forbidden_origin');
  for (const [surface, op] of [['main', 'stack.decide'], ['stack', 'settings.save'], ['onboarding', 'app.info'], ['main', '__proto__']] as const) {
    assert.equal(code(surface, page, { op, args: [] }), 'op_not_allowed', `${surface} ${op}`);
  }
  for (const message of [null, 'app.info', { args: [] }, { op: 'app.info', args: 'x' }]) assert.equal(code('main', page, message), 'invalid_args');
  assert.deepEqual(ran, []);
});

test('the setup window, which plays sounds on the chosen speaker, may ask for the speakers', async () => {
  assert.deepEqual(await handle('onboarding', page, { op: 'settings.speakers', args: [] }, new Map([['settings.speakers', () => []]])), { ok: true, value: [] });
});

test('a failed op leaves one record, without its arguments or the detail, which may hold private text; a failed preview one with it', async () => {
  const recorded: unknown[] = [];
  const handlers = new Map<string, Handler>([['app.info', () => { throw new Error('boom /Users/someone/secret'); }],
    ['avatar.preview.show', () => { throw new TypeError('no'); }],
    ['avatar.preview.facial', () => { throw new BridgeFailure('preview_render_failed', 'no view'); }]]);
  for (const op of handlers.keys()) {
    await handle('main', page, { op, args: ['private'] }, handlers, undefined, (name, error, fault) => recorded.push(opFailureRecord(name, error, 'birch', fault)));
  }
  assert.deepEqual(recorded, [{ component: 'bridge', code: 'op_failed', message: 'app.info op_failed', req: 'app.info',
      fault: { cause: 'unknown', errors: [{ type: 'Error', at: [] }] } },
    { component: 'bridge', code: 'op_failed', message: 'avatar.preview.show op_failed', req: 'avatar.preview.show',
      fault: { cause: 'internal', errors: [{ type: 'TypeError', at: [] }] } },
    { component: 'host', code: 'preview_failed', message: 'birch preview_render_failed', detail: 'no view', req: 'avatar.preview.facial',
      fault: { cause: 'unknown', errors: [{ type: 'preview_render_failed', at: [] }] } }]);
});

test('the record of a failed op names the shell\'s own fixed sentence, in any language, and no sentence with something filled in', async () => {
  const record = (detail: string) => opFailureRecord('avatar.playAction', { code: 'failed', detail }, null);
  const bare = { component: 'bridge', code: 'op_failed', message: 'avatar.playAction failed', req: 'avatar.playAction' };
  try {
    for (const language of ['zh-Hans', 'en', 'ja']) {
      await i18n.changeLanguage(language);
      for (const gender of ['female', undefined] as const) {
        setCharacterGender(gender);
        assert.deepEqual(record(i18n.t('appMain:shared.notConnected')), { ...bare, detail: 'appMain:shared.notConnected' });
        assert.deepEqual(record(i18n.t('appCommon:desktopAction.cannotStop')), { ...bare, detail: 'appCommon:desktopAction.cannotStop' });
      }
      assert.deepEqual(record(i18n.t('appMain:open.terminalError', { error: '/Users/someone/secret' })), bare);
      assert.deepEqual(record(''), bare);
    }
  } finally {
    await i18n.changeLanguage('zh-Hans');
  }
});
