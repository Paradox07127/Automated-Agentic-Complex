// The shell destroys the closed main window's page unless it says that it is in use: typed text must not go with it.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { Composer, type ComposerProps } from '../../src/pages/chat/Composer';
import { watchPageInUse } from '../../src/shell/pageInUse';
import { Dialog, Field, SearchField } from '../../src/ui';

const inUse = () => window.pageInUse!();
const type = (label: string, value: string) => fireEvent.input(screen.getByRole('textbox', { name: label }), { target: { value } });

beforeEach(() => void (window.agenticComplex = createFakeBridge({ surface: 'main', still: true })));
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});
watchPageInUse();

it('is in use while a field holds typed text, a dialog is open or an import runs, and not for a search', async () => {
  const { rerender } = render(<><Field label="title" /><SearchField label="search" value="" /></>);
  type('search', 'find');
  expect(await inUse()).toBe(false);
  type('title', 'half a tit');
  expect(await inUse()).toBe(true);
  type('title', '');
  expect(await inUse()).toBe(false);
  rerender(<Dialog open title="t" onClose={() => {}}>x</Dialog>);
  expect(await inUse()).toBe(true);
  cleanup();
  const { character } = window.agenticComplex!, { importState } = character;
  character.importState = async () => ({ ...await importState(), running: true });
  expect(await inUse()).toBe(true);
});

it('is in use while a line typed in 对话 is unsent, also with another page open', async () => {
  const props = { history: false, canAttach: true, busy: false, kernel: null, failed: null, sending: false, onSend: async () => 'sent', onResend() {}, onDiscardFailed() {}, onRecheck() {}, onStop: null, topicId: 'c1' } as ComposerProps;
  const { unmount } = render(<Composer {...props} />);
  fireEvent.input(screen.getByRole('textbox'), { target: { value: 'not sent yet' } });
  unmount();
  expect(await inUse()).toBe(true);
});
