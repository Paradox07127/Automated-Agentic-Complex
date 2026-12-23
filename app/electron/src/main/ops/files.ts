// `files.*`: native file pickers whose choice the page holds only as a handle, and
// saving an agentd export where the user chooses.
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import type { PageSession } from '../../common/page.ts';
import { isExportPath } from '../../common/routes.ts';
import { parseJson } from '../../common/json.ts';
import type { PageOps, OpsContext } from './context.ts';
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';
import { agentdError } from '../../../../../protocol/ui-bridge/shell.mts';

const FILE_PURPOSES = ['runtime_executable', 'scope_file', 'mocap_video', 'voice_model', 'plugin_package'] as const;
const FOLDER_PURPOSES = ['scope_root', 'scope_output', 'session_cwd', 'voice_base', 'plugin_folder'] as const;
export type FilePurpose = (typeof FILE_PURPOSES)[number];
export type FolderPurpose = (typeof FOLDER_PURPOSES)[number];

export function filesOps(ctx: OpsContext): PageOps {
  const pick = <P extends string>(purposes: readonly P[], ask: (purpose: P) => Promise<string | null>, file: boolean) => async ([options]: unknown[], page: PageSession) => {
    const purpose = purposes.find((p) => p === asObject(options)?.purpose);
    if (purpose === undefined) throw new BridgeFailure('invalid_args', 'purpose');
    const generation = page.generation;
    const path = await ask(purpose);
    if (path === null) return null;
    // A file's size in bytes, null when it cannot be read.
    const size = file ? await stat(path).then((s) => s.size, () => null) : undefined;
    if (generation !== page.generation) return null;
    const handle = randomUUID().toUpperCase();
    page.picked.set(handle, { purpose, path });
    return { handle, displayName: basename(path), ...(file && { size }) };
  };
  return {
    'files.pickFile': pick(FILE_PURPOSES, (p) => ctx.dialog.pickFile(p), true),
    'files.pickFolder': pick(FOLDER_PURPOSES, (p) => ctx.dialog.pickFolder(p), false),
    /** GETs an export agentd serves, then asks where to save it; false when the user declined or cancelled. */
    'files.saveAgentdExport': async ([options], page) => {
      const o = asObject(options) ?? {};
      if (typeof o.path !== 'string' || !isExportPath(o.path)) throw new BridgeFailure('invalid_args', 'export path');
      const generation = page.generation;
      let name = basename(typeof o.suggestedName === 'string' ? o.suggestedName : '');
      if (name === '' || name === '.' || name === '..') name = 'export';
      if (!name.toLowerCase().endsWith('.json')) name += '.json';
      if (o.path.endsWith('?with_text=1') && !(await ctx.confirm(i18n.t('appMain:files.exportWithText')))) return false;
      if (!ctx.agentd) throw new BridgeFailure('offline', 'agentd is unreachable');
      let reply: { status: number; body: Buffer };
      try {
        reply = await ctx.agentd.request('GET', o.path);
      } catch {
        throw new BridgeFailure('offline', 'agentd is unreachable');
      }
      if (reply.status < 200 || reply.status >= 300) {
        const e = agentdError(reply.status, parseJson(reply.body.toString('utf8')));
        throw new BridgeFailure('failed', e.detail ?? e.code);
      }
      if (generation !== page.generation) return false;
      return ctx.dialog.saveFile(reply.body, name);
    },
  };
}
