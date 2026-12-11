export type TurnRes = '成功' | '失败' | '打断' | '跳过' | '进行中' | '待处理' | '仅生成文字' | '状态未知';
export interface TiMem {
  id: string;
  text: string;
}
