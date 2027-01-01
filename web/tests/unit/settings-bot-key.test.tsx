import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { demoNative } from '../../src/mock/settings';
import { PilotRows } from '../../src/pages/settings/groups/Pilots';
import { pluginsOn, pluginsReset } from './plugins';
import { SettingsHost } from './settingsHarness';

beforeEach(() => {
  pluginsOn();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

it('says that an empty key field keeps the saved key only while the bot is the same service', async () => {
  render(<SettingsHost native={await demoNative()}><PilotRows /></SettingsHost>);
  fireEvent.click(await screen.findByRole('button', { name: /Hermes/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '修改' }));
  const key = screen.getByLabelText('密钥', { selector: 'input' });
  const keptAt = (url: string) => {
    fireEvent.change(screen.getByLabelText('地址', { selector: 'input' }), { target: { value: url } });
    return key.getAttribute('placeholder') !== null;
  };
  expect(['http://127.0.0.1:8642/v1', 'http://127.0.0.1:8642/v2', 'http://127.0.0.1:8643/v1', 'http://localhost:8642/v1', 'https://127.0.0.1:8642/v1', 'http://'].map(keptAt))
    .toEqual([true, true, false, false, false, false]);
});
