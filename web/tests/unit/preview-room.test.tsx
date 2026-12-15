// The room preview: useLivePreview's `room` goes to avatar.preview.show, and usePreviewRoom reads avatar.preview.room and moves her
// with avatar.preview.control `station`.
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { PreviewControl, PreviewPlacement, PreviewRoomState } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { usePreviewRoom, useLivePreview, type PreviewRoom } from '../../src/features/character/usePreview';

const RECT = { x: 0, y: 0, width: 640, height: 360, top: 0, left: 0, right: 640, bottom: 360, toJSON: () => ({}) } as DOMRect;
const ROOM: PreviewRoomState = { scene: 'inn', on: true, station: 'chat', camera: 'main', default: 'hall',
  stations: [{ id: 'chat', cameras: ['main', 'close'], when: ['talk'], side: 'left' }, { id: 'read', cameras: ['main', 'wide'], when: ['rest'], side: 'left' }] };

let show: Mock<(at: PreviewPlacement) => Promise<boolean>>;
let control: Mock<(c: PreviewControl) => Promise<void>>;
let room: Mock<() => Promise<PreviewRoomState>>;
let latest: PreviewRoom | null = null;

function Probe({ want }: { want?: { station?: string; camera?: string } }) {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const preview = useLivePreview(el, { character: 'si', action: undefined, blocked: false, room: want });
  latest = usePreviewRoom(preview.phase);
  return <div ref={setEl} data-testid="stage" />;
}

beforeEach(() => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  show = vi.fn(async (_at: PreviewPlacement) => true);
  control = vi.fn(async (_c: PreviewControl) => {});
  room = vi.fn(async () => ROOM);
  window.agenticComplex = { ...bridge, avatar: { ...bridge.avatar, preview: { ...bridge.avatar.preview, show, control, room } } };
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.dataset.testid === 'stage' ? RECT : ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) } as DOMRect);
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  latest = null;
  delete window.agenticComplex;
});

describe('room preview', () => {
  it('shows with the room and its opening station, and reads the room once she is drawn', async () => {
    render(<Probe want={{ station: 'chat', camera: 'main' }} />);
    await waitFor(() => expect(show).toHaveBeenCalledWith({ x: 0, y: 0, w: 640, h: 360, room: { station: 'chat', camera: 'main' } }));
    await waitFor(() => expect(latest?.state).toEqual(ROOM));
  });

  it('shows without a room when none is asked', async () => {
    render(<Probe />);
    await waitFor(() => expect(show).toHaveBeenCalledWith({ x: 0, y: 0, w: 640, h: 360 }));
  });

  it('another opening station does not show again; turning the room off does', async () => {
    const { rerender } = render(<Probe want={{ station: 'chat' }} />);
    await waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    rerender(<Probe want={{ station: 'read' }} />);
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(show).toHaveBeenCalledTimes(1);
    rerender(<Probe />);
    await waitFor(() => expect(show).toHaveBeenCalledTimes(2));
    expect(show.mock.calls[1]![0]).toEqual({ x: 0, y: 0, w: 640, h: 360 });
  });

  it('go sends the station control and reads the room again', async () => {
    render(<Probe want={{}} />);
    await waitFor(() => expect(latest?.state).not.toBeNull());
    const reads = room.mock.calls.length;
    await act(() => latest!.go('read', 'wide'));
    expect(control).toHaveBeenCalledWith({ op: 'station', station: 'read', camera: 'wide' });
    expect(room.mock.calls.length).toBe(reads + 1);
  });

  it('go rejects with the shell\'s error for a station the room lacks', async () => {
    control.mockRejectedValueOnce({ code: 'preview_request_invalid', detail: 'unknown_station nowhere:-' });
    render(<Probe want={{}} />);
    await waitFor(() => expect(latest?.state).not.toBeNull());
    await expect(latest!.go('nowhere')).rejects.toMatchObject({ code: 'preview_request_invalid' });
  });
});
