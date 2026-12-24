/** `GET /character/acp/agents`: three agents on this computer, one not checked yet and one signed out, and a picked one that is gone. */
export const ACP_AGENTS = [
  { id: 'opencode', name: 'OpenCode', version: '1.4.2', found: true, probe: { ok: true, auth_methods: [], error: null }, lockable: true },
  { id: 'goose', name: 'goose', version: null, found: true, probe: null, lockable: false },
  { id: 'kimi', name: 'Kimi Code', version: '0.9.0', found: true, probe: { ok: false, auth_methods: [{ id: 'login', name: 'Kimi' }], error: 'acp_auth_required' }, lockable: false },
];
export const ACP_GONE = { id: 'qwen-code', name: 'Qwen Code', version: null, found: false, probe: null, lockable: false };
