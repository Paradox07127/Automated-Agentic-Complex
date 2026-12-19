// 角色页「声线」: a reference clip that answers after a later 试听 click is dropped, so only the last click plays.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { WireVoiceProfile, WireVoiceTuning } from '../../src/domain/wire';
import type { MockResponse, MockRoute } from '../../src/mock/types';
import { VoicePane } from '../../src/pages/character/VoicePane';

const noop = () => {};

/** A Web Audio stand-in: a source plays until the test ends it. */
class FakeAudio {
  state = 'running';
  currentTime = 0;
  destination = {};
  createBuffer = (_c: number, n: number, rate: number) => ({ duration: n / rate, getChannelData: () => new Float32Array(n) });
  createBufferSource = () => ({ buffer: null, onended: null, connect: noop, start: noop, stop: noop });
  createGain = () => ({ gain: { value: 1 }, connect: noop });
  resume = async () => {};
  close = async () => {};
}

const UNSET_TUNING: WireVoiceTuning = { profile: null, postprocess: null, reference_id: null, temperature: null, top_k: null, sample_steps: null, cfg_rate: null, loudness_db: null };
const PROFILE: WireVoiceProfile = {
  id: '',
  variant: 'v5turbo',
  postprocess: 'fix',
  defaults: { temperature: 0.7, top_k: 5, sample_steps: 4, cfg_rate: 0 },
  default_reference_id: 'clip-a',
  references: [{ id: 'clip-a', text: '甲甲甲', duration_s: 1 }],
  version: null,
};

/** The reference clip's answers, held until the test lets each go. */
let answers: Array<() => void> = [];
/** The tunings PUT …/voice saved. */
let saves: WireVoiceTuning[] = [];

function open(tuning: WireVoiceTuning = UNSET_TUNING) {
  const voice: MockRoute = {
    method: 'GET',
    path: '/characters/:character_id/voice',
    handler: () => ({ status: 200, body: { tuning, language: 'zh', service: { profiles: [PROFILE], reason: null }, gsv_api: null, openai_speech: null } }),
  };
  const save: MockRoute = {
    method: 'PUT',
    path: '/characters/:character_id/voice',
    handler: ({ body }) => {
      const sent = (body as { tuning: WireVoiceTuning }).tuning;
      saves.push(sent);
      return { status: 200, body: { tuning: sent, gsv_api: null, openai_speech: null } };
    },
  };
  const reference: MockRoute = {
    method: 'GET',
    path: '/voice/reference',
    handler: () => new Promise<MockResponse>((r) => answers.push(() => r({ status: 200, body: { sample_rate: 24000, pcm_base64: 'AAAAAA==' } }))),
  };
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes: [voice, save, reference] });
  const settings = window.agenticComplex.settings;
  const read = settings.read.bind(settings);
  vi.spyOn(settings, 'read').mockImplementation(async () => {
    const r = await read();
    return { ...r, saved: { ...r.saved, voiceProvider: 'gsv_cpp' } };
  });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <VoicePane character="si" toast={noop} />
    </QueryClientProvider>,
  );
}

const click = (el: Element) => act(async () => void fireEvent.click(el));
const tab = (name: string) => screen.getByRole('tab', { name: new RegExp(name) });
const line = (label: string) => within(screen.getByRole('list', { name: '语音记录' })).getByRole('button', { name: new RegExp(label) });
/** Whether the line's clip plays now. */
const playing = (label: string) => line(label).closest('[data-line]')!.hasAttribute('data-playing');
const playReference = async () => {
  await click(tab('声线'));
  await click(await screen.findByRole('button', { name: '播放参考音频' }));
  await click(tab('语音记录'));
};

beforeEach(() => {
  answers = [];
  saves = [];
  vi.stubGlobal('AudioContext', FakeAudio);
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('参考音频 answering late', () => {
  it('does not stop a line synthesized after it was asked for', async () => {
    open();
    await screen.findByRole('list', { name: '语音记录' });
    await playReference();
    await click(line('早安'));
    await waitFor(() => expect(playing('早安')).toBe(true));
    expect(answers).toHaveLength(1);
    await act(async () => answers[0]!());
    expect(playing('早安')).toBe(true);
  });

  it('does not stop a line played from the cache after it was asked for', async () => {
    open();
    await screen.findByRole('list', { name: '语音记录' });
    await click(line('早安'));
    await waitFor(() => expect(playing('早安')).toBe(true));
    await click(line('早安'));
    expect(playing('早安')).toBe(false);
    await playReference();
    await click(line('早安'));
    expect(playing('早安')).toBe(true);
    await act(async () => answers[0]!());
    expect(playing('早安')).toBe(true);
  });
});

describe('高级参数 恢复默认', () => {
  it('sets back only the advanced parameters', async () => {
    open({ ...UNSET_TUNING, profile: '', temperature: 0.9 });
    await click(await screen.findByRole('tab', { name: /声线/ }));
    await click(await screen.findByRole('button', { name: /^高级参数/ }));
    await click(await screen.findByRole('button', { name: '恢复默认' }));
    await click(screen.getByRole('button', { name: '应用' }));
    await waitFor(() => expect(saves).toEqual([{ ...UNSET_TUNING, profile: '' }]));
  });

  it('waits while no advanced parameter is set', async () => {
    open({ ...UNSET_TUNING, profile: '', loudness_db: 3 });
    await click(await screen.findByRole('tab', { name: /声线/ }));
    await click(await screen.findByRole('button', { name: /^高级参数/ }));
    expect((await screen.findByRole('button', { name: '恢复默认' })).getAttribute('aria-disabled')).toBe('true');
  });
});
