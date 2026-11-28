/** `/trace/turns/{id}` event (trace_store.py `_emit`); only the fields the trace page reads. */
export interface TraceEvent {
  kind: string;
  status: string;
  t_wall: string;
  duration_ms?: number;
  attrs: Record<string, unknown>;
  producer?: string;
  producer_epoch?: number;
}

export type TurnRes = '成功' | '失败' | '打断' | '跳过' | '进行中' | '待处理' | '仅生成文字' | '状态未知';
export interface TiMem {
  id: string;
  text: string;
}
