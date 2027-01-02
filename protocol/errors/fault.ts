// Where and why something failed, in values of the program alone: no text of an error, which can hold a file's name or the
// user's words. For the shell and its pages; agentd's is agent/agentd/infra/fault.py. An error report is made of these
// (app/electron/src/common/report.ts).
import type { FaultCause as Cause } from './errors.generated.ts';

/** An error the app raises to tell its user something: `why` is its cause, a plain no unless it is given. */
export class Refusal extends Error {
  readonly why: Cause;
  constructor(message: string, why: Cause = 'refused', cause?: unknown) {
    super(message, { cause });
    this.why = why;
  }
}

/** One error of a chain: its class and the program's own places `file:line:column`, the innermost first. */
export interface Link { type: string; at: string[] }

export interface Fault { cause: Cause; errors: Link[]; errno?: string }

const PLACES = 8, LINKS = 4;
const SLIPS = [TypeError, ReferenceError, RangeError, SyntaxError];
const CAUSES: Record<string, Cause> = { ENOENT: 'file_missing', EACCES: 'no_permission', EPERM: 'no_permission', EBUSY: 'file_locked',
  ENOSPC: 'disk_full', ENOMEM: 'out_of_memory', ETIMEDOUT: 'timed_out', ECONNREFUSED: 'offline', ECONNRESET: 'offline', ENOTFOUND: 'offline' };

interface Site { file: string; line: number; column: number }
const sites = new WeakMap<object, Site[]>();

/** V8 formats a stack once, at its first read. From here on it also keeps the places apart from the text, in which an error's
 *  message can pass for a place. To be called before anything else runs. */
export function keepPlaces(): void {
  Error.prepareStackTrace = (error, calls) => {
    sites.set(error, calls.flatMap((c) => {
      const file = c.getFileName();
      return file ? [{ file, line: c.getLineNumber() ?? 0, column: c.getColumnNumber() ?? 0 }] : [];
    }));
    return [String(error), ...calls.map((c) => `    at ${c}`)].join('\n');
  };
}

const chain = (error: unknown): Error[] => {
  const links: Error[] = [];
  for (let e = error; e instanceof Error && !links.includes(e) && links.length < LINKS; e = e.cause) links.push(e);
  return links.reverse();
};

function causeOf(error: Error): Cause | null {
  if (error instanceof Refusal) return error.why;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && Object.hasOwn(CAUSES, code)) return CAUSES[code]!;
  if (error.name === 'TimeoutError') return 'timed_out';
  return SLIPS.some((slip) => error instanceof slip) ? 'internal' : null;
}

/** Whether the program itself made the error: no network, file, service or user input can. */
export function slipped(error: unknown): boolean {
  const first = chain(error)[0];
  return first instanceof TypeError || first instanceof ReferenceError || first instanceof RangeError;
}

/** The script of the app `file` is, by its name in a report: the shell's own, or one of the pages'. */
const ownScript = (file: string): string | null => /[\\/]dist[\\/](main\.mjs|preload\.cjs)$/.exec(file)?.[1]
  ?? /^agentic-complex-ui:.*\/(assets\/[\w.~-]+\.js)$/.exec(file)?.[1] ?? null;

/** What a native process's own last words tell of the memory or the graphics card; null when nothing. */
export function memoryCause(text: string): Cause | null {
  if (/device[ _]?(lost|removed)/i.test(text)) return 'gpu_lost';
  if (!/out[ _]?of[ _]?(device|host|pool)?[ _]?memory|bad_alloc|MemoryError|cannot allocate memory|insufficient memory/i.test(text)) return null;
  return /device|metal|vk_|gpu/i.test(text.replace(/VK_ERROR_OUT_OF_HOST_MEMORY/g, 'out of memory')) ? 'gpu_out_of_memory' : 'out_of_memory';
}

/** An errno a native process told in its words: a Vulkan result, or an HRESULT as `HR_<hex>`. */
export const NATIVE_ERRNO = /^(VK_ERROR_[A-Z_]{3,32}|HR_[89A-F][0-9A-F]{7})$/;

/** The number the system gave a native process's failure, by its words: the last HRESULT is the reason of the one before. */
export function nativeErrno(text: string): { errno?: string } {
  const code = /\bVK_ERROR_[A-Z_]{3,32}\b/.exec(text)?.[0] ?? text.match(/\b0x[89a-f][0-9a-f]{7}\b/gi)?.at(-1)?.toUpperCase().replace('0X', 'HR_');
  return code === undefined ? {} : { errno: code };
}

const CODE_CAUSES: Record<string, Cause> = { startup_timeout: 'timed_out', preview_first_frame_timeout: 'timed_out', switch_timeout: 'timed_out',
  gpu_unavailable: 'gpu_unavailable', no_disk_space: 'disk_full', disk_full: 'disk_full', store_damaged: 'file_corrupt', local_data_newer_version: 'version_mismatch', file_in_use: 'file_locked', file_access_denied: 'no_permission', package_of_another_version: 'version_mismatch',
  // A character package the user brought.
  ...Object.fromEntries(['pack_rejected', 'pack_frame_missing', 'pack_clip_missing', 'expression_mapping_unadaptable', 'catalog_character_identity_mismatch',
    'missing_or_escaping_file', 'invalid_persona_or_lore', 'missing_character_definition', 'invalid_json', 'invalid_character_id', 'invalid_character_version',
    'missing_display_name', 'character_definition_too_large', 'invalid_package'].map((code) => [code, 'bad_input' as const])) };

/** The fault of a failure told by its code alone (errors.json). */
export const codeFault = (code: string): Fault => ({ cause: CODE_CAUSES[code] ?? 'unknown', errors: [{ type: code, at: [] }] });

export function faultOf(error: unknown): Fault {
  const links = chain(error);
  const errors = links.map((e) => {
    void e.stack;
    const at = (sites.get(e) ?? []).flatMap((s) => {
      const name = ownScript(s.file);
      return name === null ? [] : [`${name}:${s.line}:${s.column}`];
    });
    return { type: e.constructor.name, at: at.slice(0, PLACES) };
  });
  const errno = links.map((e) => (e as { code?: unknown }).code).find((c): c is string => typeof c === 'string' && /^E[A-Z0-9]{2,15}$/.test(c));
  const cause = links.map(causeOf).find((c) => c !== null) ?? 'unknown';
  return { cause, errors, ...(errno !== undefined && { errno }) };
}
