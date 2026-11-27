import { AgentdCallError } from '../../../bridge/agentd';
import { failureText } from '../../../domain/errorText';

export function why(e: unknown): string {
  if (e instanceof AgentdCallError) return failureText(e).text;
  if (e && typeof e === 'object' && 'detail' in e && typeof e.detail === 'string' && e.detail) return e.detail;
  return e instanceof Error ? e.message : String(e);
}
