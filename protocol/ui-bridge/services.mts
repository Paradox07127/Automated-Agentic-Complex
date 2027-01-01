// What a `services` record may hold, checked by the settings page before a save and by the shell at each save and launch.
import type { ServiceId, ServiceRecord } from './shell.mts';

/** The names of its texts, protocol/i18n appCommon `config.service`. */
export type ServiceProblem = 'urlEmpty' | 'scheme' | 'invalid' | 'parts' | 'https' | 'loopback' | 'command';

export const isLoopback = (u: URL): boolean => ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);

/** What agentd's api_url_problem calls malformed in `url`: not http or https, a host or port that cannot be, or with user information, a query or a fragment. */
export function urlProblem(url: string): 'scheme' | 'invalid' | 'parts' | null {
  // URL.parse drops the blanks around an address, which agentd would keep.
  if (!/^https?:/i.test(url) || url !== url.trim()) return 'scheme';
  const u = URL.parse(url);
  if (!u || u.port === '0' || /\s/.test(url)) return 'invalid';  // URL.parse drops a tab or line break inside
  return /^https?:[\\/]*[^\\/?#]*@/i.test(url) || u.search || u.hash ? 'parts' : null;  // URL.parse drops a bare @
}

/** agentd's on_local_network: whether `u` names this machine or one a public DNS name or address does not reach. */
export function isLocalNetwork(u: URL): boolean {
  const host = u.hostname.replace(/\.$/, '');
  if (/^\[(::1\]|f[cd]..:|fe[89ab].:)/.test(host)) return true;
  if (!/[.[]/.test(host) || /\.(local|lan|internal|home\.arpa|ts\.net)$/.test(host)) return true;
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;
  const [a, b] = host.split('.').map(Number) as [number, number];
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/** The field that keeps a service's record from being saved or launched, and why; null when it holds. */
export function serviceProblem(r: ServiceRecord): [field: 'url' | 'command', why: ServiceProblem] | null {
  if (r.mode === 'off' || r.mode === 'app') return null;
  if (r.url.trim() === '') return ['url', 'urlEmpty'];
  const bad = urlProblem(r.url);
  if (bad) return ['url', bad];
  const u = new URL(r.url);
  if (r.mode === 'url') {
    // A key or token and the words themselves travel in the clear over http.
    return u.protocol === 'http:' && !isLocalNetwork(u) ? ['url', 'https'] : null;
  }
  if (!isLoopback(u) || u.port === '') return ['url', 'loopback'];
  return r.command[0] ? null : ['command', 'command'];
}

/** One argument as the command field of the settings page reads it back: bare, in the quotes it does not hold, or, holding both, as adjacent quoted spans. */
function quoteArg(a: string): string {
  if (a !== '' && !/[\s"']/.test(a)) return a;
  if (!a.includes('"')) return `"${a}"`;
  if (!a.includes("'")) return `'${a}'`;
  return a
    .split(/(["'])/)
    .filter(Boolean)
    .map((p) => (p === '"' ? `'"'` : p === "'" ? `"'"` : `'${p}'`))
    .join('');
}

/** `argv` as the one line the settings page edits and the shell asks about. */
export const joinCommand = (argv: readonly string[]): string => argv.map(quoteArg).join(' ');

export type VoiceInterface = 'breeze' | 'gsv' | 'openai';

/** Each voice interface's service, the `voice_provider` that speaks through it, and the built-in engine's one where it has one. */
export const VOICES: Readonly<Record<VoiceInterface, { service: Extract<ServiceId, `tts_${string}`>; provider: string; builtin?: string }>> = {
  breeze: { service: 'tts_breeze', provider: 'breeze_api', builtin: 'breeze_cpp' },
  gsv: { service: 'tts_api', provider: 'gsv_api', builtin: 'gsv_cpp' },
  openai: { service: 'tts_openai', provider: 'openai_speech' },
};

/** The interface `voice_provider` belongs to; null for no provider. */
export const voiceInterface = (provider: unknown): VoiceInterface | null =>
  typeof provider !== 'string' ? null : (Object.keys(VOICES) as VoiceInterface[]).find((i) => [VOICES[i].provider, VOICES[i].builtin].includes(provider)) ?? null;
