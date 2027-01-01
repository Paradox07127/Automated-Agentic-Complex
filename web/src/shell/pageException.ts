import { faultOf, keepPlaces } from '../../../protocol/errors/fault.ts';

/** Logs a page's exception for the shell, which writes it to ui.log and as a `page_exception` record to error.jsonl:
 *  `page_exception: [<route>: ]<Type: message>`, then its fault as JSON, the component stack's first frame or the place, and the error's stack. */
export function reportPageException(error: unknown, componentStack: string | null | undefined, route?: string): void {
  // A rejected bridge call is a plain `{code, detail}`, whose detail may hold private text.
  const { code } = Object(error) as { code?: unknown };
  const head = error instanceof Error ? `${error.name}: ${error.message}` : typeof code === 'string' ? code : String(error);
  const frame = (componentStack ?? '').split('\n').map((l) => l.trim()).find((l) => l !== '') ?? '';
  const stack = error instanceof Error ? (error.stack ?? '') : '';
  console.error(`page_exception: ${route ? `${route}: ` : ''}${head.split('\n')[0]}\n${JSON.stringify(faultOf(error))}\n${frame}\n${stack}`);
}

keepPlaces();
window.addEventListener('error', (e) => {
  if (e.error === null || e.error === undefined) return;
  e.preventDefault(); // Chromium's own line has no column
  // Only an Error has a stack.
  reportPageException(e.error, e.error instanceof Error ? null : `at ${e.filename}:${e.lineno}:${e.colno}`);
});
window.addEventListener('unhandledrejection', (e) => {
  e.preventDefault();
  reportPageException(e.reason, null);
});
