export const HIDE_EXPIRY_MS = 30 * 60 * 1000;

interface VisibilityPorts {
  after(ms: number, fn: () => void): () => void;
  expired(): void;
  now?(): number;
}

export class AvatarVisibility {
  reason: string | null = null;
  /** Epoch ms; null without a hide that expires. */
  hiddenUntil: number | null = null;
  private readonly ports: VisibilityPorts;
  private cancel: (() => void) | null = null;

  constructor(ports: VisibilityPorts) {
    this.ports = ports;
  }

  set(hidden: boolean, reason: string): void {
    this.reason = reason;
    this.cancel?.();
    const expires = hidden && reason !== 'fullscreen' && reason !== 'user';
    this.cancel = expires ? this.ports.after(HIDE_EXPIRY_MS, () => this.ports.expired()) : null;
    this.hiddenUntil = expires ? (this.ports.now?.() ?? Date.now()) + HIDE_EXPIRY_MS : null;
  }
}
