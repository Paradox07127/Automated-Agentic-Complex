// Self-drawn marks of the mission panel: type icons (mission/typeicon), the location pin, the clock and the warning mark.

/** Type icon: the downward triangle plate with a person (role task), code brackets (coding session) or a clock (schedule). */
export function TypeIcon({ kind }: { kind: 'role' | 'code' | 'sched' }) {
  return (
    <svg viewBox="0 0 48 48" fill="currentColor" aria-hidden="true">
      <path d="M4 6h40L24 44z" opacity=".9" />
      {kind === 'role' && (
        <g fill="var(--ef-canvas)">
          <circle cx="24" cy="17" r="5" />
          <path d="M17 31a7 7 0 0 1 14 0z" />
        </g>
      )}
      {kind === 'code' && <path d="M18 14l3 3-5 5 5 5-3 3-8-8zM30 14l8 8-8 8-3-3 5-5-5-5z" fill="var(--ef-canvas)" />}
      {kind === 'sched' && (
        <g fill="var(--ef-canvas)">
          <path fillRule="evenodd" d="M24 10a9 9 0 1 1 0 18 9 9 0 0 1 0-18zm0 3a6 6 0 1 0 0 12 6 6 0 0 0 0-12z" />
          <path d="M23 14h2.4v5H29v2.4h-6z" />
        </g>
      )}
    </svg>
  );
}

export function Pin() {
  return (
    <svg viewBox="0 0 16 24" width="14" height="20" fill="currentColor" aria-hidden="true">
      <path fillRule="evenodd" d="M8 1a7 7 0 0 1 7 7c0 5-7 12-7 12S1 13 1 8a7 7 0 0 1 7-7zm0 4a3 3 0 1 0 0 6 3 3 0 0 0 0-6z" />
      <path d="M3 22h3v2H3zM10 22h3v2h-3z" />
    </svg>
  );
}

export function Clock({ size = 12 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true">
      <path fillRule="evenodd" d="M12 2a10 10 0 1 1 0 20 10 10 0 0 1 0-20zM12 5a7 7 0 1 0 0 14 7 7 0 0 0 0-14z" />
      <path d="M11 7h2v5h4v2h-6z" />
    </svg>
  );
}

export function Warn({ size = 22 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true">
      <path fillRule="evenodd" d="M12 2l11 19H1zM11 9v6h2V9zM11 16.5v2h2v-2z" />
    </svg>
  );
}
