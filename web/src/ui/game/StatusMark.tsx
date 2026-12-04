import type { ReactNode } from 'react';
import styles from './StatusMark.module.css';

/** 圆标里的形状：主图标（要你处理或没看的）和次图标（她在做什么）。 */
export type MarkShape =
  | 'waiting' | 'error' | 'reminder' | 'unread' | 'report' | 'morning' | 'birthday' | 'plug'
  | 'listening' | 'working' | 'watching' | 'focus' | 'background' | 'done';

// Shapes on a 24 grid; `data-cut` parts take the disc's colour, cut out of a filled shape.
const SHAPE: Record<MarkShape, ReactNode> = {
  waiting: (
    <>
      <path d="M12 2.5 21.5 12 12 21.5 2.5 12z" fill="currentColor" stroke="none" />
      <path data-cut="" d="M12 7.6v5.2" strokeWidth="2.2" />
      <circle data-cut="" cx="12" cy="16.2" r="1.3" stroke="none" />
    </>
  ),
  error: (
    <>
      <path d="M12 2.8 22.2 20.5H1.8z" fill="currentColor" stroke="none" />
      <path data-cut="" d="M12 9.2v5" strokeWidth="2.2" />
      <circle data-cut="" cx="12" cy="17.4" r="1.3" stroke="none" />
    </>
  ),
  reminder: (
    <>
      <path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.8 2.2H4.2z" />
      <path d="M10 21a2 2 0 0 0 4 0M12 3v2" />
    </>
  ),
  unread: <path d="M4.5 4.5h15a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H12l-4.5 3.5v-3.5h-3a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2zM7 9.2h10M7 12.6h6" />,
  report: (
    <>
      <path d="M5.5 2.5h13v19h-13z" />
      <path d="M8.5 6.5h7M8.5 9.5h4.5M9 18.5v-3M12 18.5v-5M15 18.5v-2" />
    </>
  ),
  morning: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.5 1.5M17.2 17.2l1.5 1.5M5.3 18.7l1.5-1.5M17.2 6.8l1.5-1.5" />
    </>
  ),
  birthday: (
    <>
      <path d="M4.5 11h15v9.5h-15zM3 7.5h18V11H3zM12 7.5v13" />
      <path d="M12 7.5C10.5 4.5 7 4 7 6s3 1.5 5 1.5zm0 0c1.5-3 5-3.5 5-1.5s-3 1.5-5 1.5z" />
    </>
  ),
  plug: <path data-plug="" d="M7.5 3.5v4.5M13.5 3.5v4.5M5 8h11v3.8a5.5 5.5 0 0 1-11 0zM10.5 17.3v2.2a2 2 0 0 0 2 2h7" />,
  listening: (
    <>
      <path d="M9 4.5a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0zM5.5 10.5a6.5 6.5 0 0 0 13 0M12 17v3.5M8.5 20.5h7" />
      <circle data-dot="" cx="19.5" cy="4.5" r="2.6" stroke="none" />
    </>
  ),
  working: (
    <>
      <circle cx="12" cy="12" r="8" opacity="0.3" />
      <path d="M12 4a8 8 0 0 1 8 8" data-spin="" />
    </>
  ),
  watching: (
    <>
      <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" />
      <circle cx="12" cy="12" r="3" fill="currentColor" stroke="none" />
    </>
  ),
  focus: (
    <>
      <circle cx="12" cy="13.5" r="7.5" />
      <path d="M12 13.5V9.5M9.5 2.5h5M12 2.5v3.5M18.3 6.8l1.6-1.6" />
    </>
  ),
  background: <path d="M12 3.5 21 8l-9 4.5L3 8zM3 12l9 4.5 9-4.5M3 16l9 4.5 9-4.5" />,
  done: <path d="M4.5 12.5 9.5 17.5 19.5 7" strokeWidth="2.8" />,
};

/** 状态圆标（游戏头顶 IconHolder + StateNode 胶囊）：深底白 .75 描边的圆，里面是形状——待批准橙菱形带 !、出错红三角带 !、提醒蓝铃、未读消息、仪式（日报、太阳、礼物）、未接入灰插头；次图标有录音、转圈、眼睛、计时、叠层、黄勾。不加阴影。她头旁的状态列用；页面行里用 StatusLamp。 */
export interface StatusMarkProps {
  shape: MarkShape;
  /** 读屏名称（带计数） */
  label: string;
  /** 30 px 次图标；默认 40 px 主图标（点击区 48） */
  small?: boolean;
  /** 胶囊里的字；不给不画胶囊 */
  cap?: string;
  /** 主图标：右上角红点橙计数；次图标：右下角小字 */
  count?: number;
  /** 水平镜像：胶囊和计数朝左。标在她头左侧时用，胶囊朝外伸、不压到她 */
  mirror?: boolean;
  /** 闪亮一下（刚收到的识读） */
  flash?: boolean;
  /** 不给时只是状态，不是按钮 */
  onClick?: () => void;
}

export function StatusMark({ shape, label, small, cap, count, mirror, flash, onClick }: StatusMarkProps) {
  const body = (
    <>
      <span className={styles.disc}>
        <svg width={small ? 16 : 22} height={small ? 16 : 22} viewBox="0 0 24 24" aria-hidden="true" focusable="false" data-shape={shape}
          fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          {SHAPE[shape]}
        </svg>
        {count != null && count > 0 && (
          <span className={small ? styles.note : styles.badge} aria-hidden="true">
            {count > 99 ? '99+' : count}
          </span>
        )}
      </span>
      {cap && (
        <span className={styles.cap} aria-hidden="true">
          {cap}
        </span>
      )}
    </>
  );
  const props = {
    className: styles.mark,
    'data-stub': 'StatusMark',
    'data-shape': shape,
    'data-small': small || undefined,
    'data-mirror': mirror || undefined,
    'data-flash': flash || undefined,
    'aria-label': label,
  };
  return onClick ? (
    <button type="button" {...props} onClick={onClick}>
      {body}
    </button>
  ) : (
    <span role="img" {...props}>
      {body}
    </span>
  );
}

export const StatusMarkDemos: Array<{ name: string; props: StatusMarkProps }> = [
  { name: 'wait', props: { shape: 'waiting', cap: '待批准 2', label: '待批准 2 项', onClick: () => {} } },
  { name: 'error', props: { shape: 'error', cap: '出错', label: '出错', onClick: () => {} } },
  { name: 'reminder', props: { shape: 'reminder', count: 1, label: '提醒 1 条', onClick: () => {} } },
  { name: 'unread', props: { shape: 'unread', count: 3, label: '未读 3 条', onClick: () => {} } },
  { name: 'report', props: { shape: 'report', label: '今日汇报', onClick: () => {} } },
  { name: 'morning', props: { shape: 'morning', label: '早安', onClick: () => {} } },
  { name: 'birthday', props: { shape: 'birthday', label: '生日', onClick: () => {} } },
  { name: 'offline', props: { shape: 'plug', label: '未接入', onClick: () => {} } },
  { name: 'offline-mirror', props: { shape: 'plug', label: '未接入', mirror: true, onClick: () => {} } },
  { name: 'listening', props: { shape: 'listening', small: true, label: '录音中' } },
  { name: 'working', props: { shape: 'working', small: true, label: '执行中' } },
  { name: 'watching', props: { shape: 'watching', small: true, label: '观察桌面' } },
  { name: 'focus', props: { shape: 'focus', small: true, count: 18, label: '专注 还剩 18 分钟' } },
  { name: 'background', props: { shape: 'background', small: true, count: 2, label: '后台任务 2 个' } },
  { name: 'done', props: { shape: 'done', small: true, label: '已完成' } },
];
