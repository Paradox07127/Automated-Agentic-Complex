import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { interactionShell } from '../src/main/interaction/shell.ts';
import type { Actions } from '../src/common/c3.ts';
import { GIFT_IDS, type Gift } from '../../../protocol/ui-bridge/desktop.mts';

const words = (text: string) => ({ 'zh-Hans': text, en: text, ja: text });
const TEA: Gift = { id: 'tea', name: words('Tea'), about: words('A box of tea.'), pick: 'harbour', topics: ['life'], icon: 'icons/tea.png' };

function shellWith(t: TestContext, avatar_click: string, gifts = () => [TEA]) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls: string[] = [], requests: unknown[] = [];
  const link = {
    currentCharacter: 'a', performing: false,
    actions: async (character: string): Promise<Actions> => ({
      v: 1, type: 'actions', character, switches: {},
      actions: [{ id: GIFT_IDS[0]!, name: 'Gift', trigger: '', section: 'react', duration: 1, required_reason: null, missing: null, fits_bust: true }],
    }),
    playAction: async () => {},
  };
  const desktop = { quickInputOpen: false, notice() {}, pushState() {},
    openQuickInput() { calls.push('quickInput'); desktop.quickInputOpen = true; return 'clicked'; },
    closeQuickInput() { calls.push('close'); desktop.quickInputOpen = false; } };
  const shell = interactionShell({
    request: async (_method, path, body) => { calls.push(path); requests.push(body); return { status: 202, body: '{}' }; }, gifts,
    settings: () => ({ avatar_click }), saveSettings: async () => ({}), link, desktop: () => desktop,
    openChat: () => calls.push('chat'), onContextMenu: (at, held) => calls.push(`menu ${at.x},${at.y} ${held}`),
    onRingPointer() {}, log() {},
  });
  return { shell, desktop, link, requests, click: () => shell.click({ kind: 'left', at: { x: 5, y: 6 }, region: null }),
    after: (ms: number) => { t.mock.timers.tick(ms); return calls.splice(0); } };
}

test('she answers a run of clicks once, as it ends; a double click opens the chat instead; a right click opens the wheel', (t) => {
  const { shell, click, after } = shellWith(t, 'interact');
  click();
  assert.deepEqual(after(500), []);
  click();
  assert.deepEqual(after(790), []);
  assert.deepEqual(after(10), ['/interaction/tap']);
  click();
  shell.click({ kind: 'double' });
  assert.deepEqual(after(2000), ['chat']);
  shell.click({ kind: 'right', at: { x: 300, y: 400 } });
  assert.deepEqual(after(0), ['menu 300,400 false']);
});

test('while she dances a click or a double click does nothing, a run it cut off is not answered later, and the wheel still opens', (t) => {
  for (const avatar_click of ['interact', 'quick_input']) {
    const { shell, link, click, after } = shellWith(t, avatar_click);
    if (avatar_click === 'interact') click();
    link.performing = true;
    click();
    shell.click({ kind: 'double' });
    assert.deepEqual(after(2000), []);
    shell.click({ kind: 'right', at: { x: 300, y: 400 } });
    assert.deepEqual(after(0), ['menu 300,400 false']);
    link.performing = false;
    click();
    assert.deepEqual(after(2000), [avatar_click === 'interact' ? '/interaction/tap' : 'quickInput']);
    t.mock.timers.reset();
  }
});

test('pending clicks and a gift that has just started stay with the chosen character', async (t) => {
  const { shell, link, click, requests, after } = shellWith(t, 'interact');
  click();
  link.currentCharacter = 'b';
  assert.deepEqual(after(1000), []);
  click();
  link.currentCharacter = 'a';
  click();
  assert.deepEqual(after(1000), ['/interaction/tap']);
  await shell.actions.gift(null);
  assert.partialDeepStrictEqual(requests, [{ character_id: 'a', count: 1 }, { character_id: 'a', action_id: GIFT_IDS[0] }]);
  link.playAction = async () => { link.currentCharacter = 'b'; };
  await assert.rejects(shell.actions.gift(null));
  assert.equal(requests.length, 2);
});

test('her own gift plays while the list of gifts cannot be read', async (t) => {
  const { shell, requests } = shellWith(t, 'interact', () => { throw new SyntaxError('gifts.json'); });
  await shell.actions.gift(null);
  assert.deepEqual(requests, [{ character_id: 'a', action_id: GIFT_IDS[0] }]);
});

test('the gift the user picked goes to agentd with its name, what it is and its tags; one the app does not have plays nothing', async (t) => {
  const { shell, link, requests } = shellWith(t, 'interact');
  await shell.actions.gift('tea');
  const { id: _, icon: __, ...gift } = TEA;
  assert.deepEqual(requests, [{ character_id: 'a', action_id: GIFT_IDS[0], gift }]);
  link.playAction = async () => assert.fail();
  await assert.rejects(shell.actions.gift('coal'));
  assert.equal(requests.length, 1);
});

test('set to 打开快速输入, a click opens it at once and she says nothing; a double click leaves only the chat open', (t) => {
  const { shell, desktop, click, after } = shellWith(t, 'quick_input');
  click();
  assert.deepEqual(after(0), ['quickInput']);
  assert.deepEqual(after(2000), []);
  click();
  shell.click({ kind: 'double' });
  assert.deepEqual(after(2000), ['chat'], 'an input open before the double click stays');
  desktop.quickInputOpen = false;
  click();
  shell.click({ kind: 'double' });
  assert.deepEqual(after(2000), ['quickInput', 'close', 'chat']);
});

test('展示方式 writes the view and 立体窗口 in one save; 全身 leaves 立体窗口 as the user set it', async () => {
  const saves: unknown[] = [];
  const { actions } = interactionShell({
    request: async () => ({ status: 202, body: '{}' }), gifts: () => [], settings: () => ({}), saveSettings: async (rows) => { saves.push(rows); return {}; },
    link: { currentCharacter: null, performing: false, actions: () => assert.fail(), playAction: () => assert.fail() }, desktop: () => null, openChat() {}, onContextMenu() {}, onRingPointer() {}, log() {},
  });
  for (const framing of ['window', 'bust', 'full'] as const) await actions.framing(framing);
  assert.deepEqual(saves, [{ 'beh.framing': 'bust', 'rnd.bustWindow': true }, { 'beh.framing': 'bust', 'rnd.bustWindow': false }, { 'beh.framing': 'full' }]);
});
