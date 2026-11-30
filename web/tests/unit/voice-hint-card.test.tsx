import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { VoiceHintStackCard } from '../../src/surfaces/stack/cards/VoiceHintStackCard';
import { stubMatchMedia } from './mediaStub';

// The voice card's model download shows on the shared LoadBar, light lines for the dark frame.

stubMatchMedia();
afterEach(cleanup);

describe('voice hint download', () => {
  it('draws the download on a dark-tone LoadBar at its share', () => {
    const card = { id: 'voice-hint', kind: 'notice', variant: 'voice', at: 0, phase: 'downloading', title: '首次使用需下载语音识别模型', fraction: 0.42, received_mb: 42, total_mb: 100 } as const;
    render(<VoiceHintStackCard card={card} top={false} act={() => {}} />);
    const bar = screen.getByRole('meter', { name: '下载进度' });
    expect(bar.getAttribute('data-stub')).toBe('LoadBar');
    expect(bar.getAttribute('data-tone')).toBe('dark');
    expect(bar.getAttribute('aria-valuenow')).toBe('42');
  });
});
