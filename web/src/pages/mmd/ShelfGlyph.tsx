/** The shelf's line icons, on a 16 grid. */
const PATHS = {
  play: <path fill="currentColor" stroke="none" d="M5 2.5v11L13.5 8z" />,
  camera: <><rect x="1.5" y="4" width="9" height="8" rx="1.5" /><path d="m10.5 7 4-2v6l-4-2" /></>,
  star: <path d="m8 2 1.8 3.9 4.2.5-3.1 2.9.8 4.2L8 11.4l-3.7 2.1.8-4.2L2 6.4l4.2-.5z" />,
  more: <path strokeWidth="2.6" d="M3.5 8h0M8 8h0M12.5 8h0" />,
  plus: <path d="M8 3v10M3 8h10" />,
  close: <path d="m4 4 8 8M12 4l-8 8" />,
  queue: <><path d="M2 4h9M2 8h9M2 12h5" /><path fill="currentColor" stroke="none" d="m10 9.5 4.5 2.5-4.5 2.5z" /></>,
  next: <path d="M2 4h11M2 12h6M2 8h6M11 7v6M8.5 10.5 11 13l2.5-2.5" />,
  list: <path d="M2 4h9M2 8h6M2 12h6M12 8v6M9 11h6" />,
};

export function ShelfGlyph({ name }: { name: keyof typeof PATHS }) {
  return (
    <svg width="1em" height="1em" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden focusable="false">
      {PATHS[name]}
    </svg>
  );
}
