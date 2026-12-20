// Pure geometric Endfield-inspired industrial SVG blueprints for capabilities, guides, and core concept diagrams.
// Zero copyrighted game textures: crisp structural vectors, coordinate ticks, contour arcs, and #FFF100 highlights.
import type { PluginId } from '../../../../protocol/plugins/plugins.generated.mts';
import styles from './Schematics.module.css';

interface SchematicProps {
  id: PluginId | string;
  compact?: boolean;
  className?: string;
}

function glyphFor(id: string) {
  switch (id) {
    case 'light_ai':
      return (
        <>
          <rect x="26" y="18" width="88" height="38" fill="rgba(255,255,255,0.02)" stroke="currentColor" strokeWidth="1.2" />
          <path d="M26 56 L36 66 L46 56" fill="none" stroke="currentColor" strokeWidth="1.2" />
          <line x1="38" y1="31" x2="98" y2="31" stroke="#FFF100" strokeWidth="2" />
          <line x1="38" y1="41" x2="82" y2="41" stroke="currentColor" strokeOpacity="0.55" strokeWidth="1.2" />
          <line x1="114" y1="46" x2="128" y2="46" stroke="#FFF100" strokeDasharray="3 3" className={styles.flow} />
          <rect x="128" y="32" width="66" height="36" fill="rgba(255,241,0,0.07)" stroke="#FFF100" strokeWidth="1.2" />
          <circle cx="145" cy="50" r="3.2" fill="#FFF100" className={styles.pulse} />
          <circle cx="161" cy="50" r="3" fill="currentColor" fillOpacity="0.6" />
          <circle cx="177" cy="50" r="3" fill="currentColor" fillOpacity="0.3" />
          <text x="134" y="27" fill="currentColor" fillOpacity="0.4" fontSize="7" fontFamily="monospace">MEM.SYNC</text>
        </>
      );
    case 'voice':
      return (
        <>
          <line x1="20" y1="46" x2="200" y2="46" stroke="currentColor" strokeOpacity="0.22" strokeDasharray="3 3" />
          {[36, 48, 60, 72, 84, 96, 108, 120, 132, 144, 156, 168, 180].map((x, i) => {
            const h = [8, 18, 12, 28, 38, 22, 44, 30, 16, 34, 20, 14, 10][i]!;
            const hot = i === 4 || i === 6 || i === 9;
            const anim = i % 3 === 0 ? styles.bar1 : i % 3 === 1 ? styles.bar2 : styles.bar3;
            return (
              <rect
                key={x}
                x={x - 3}
                y={46 - h / 2}
                width="6"
                height={h}
                fill={hot ? '#FFF100' : 'currentColor'}
                fillOpacity={hot ? 0.95 : 0.38}
                className={hot ? anim : undefined}
              />
            );
          })}
          <path d="M22 20 L32 20 M22 20 L22 30 M198 72 L188 72 M198 72 L198 62" stroke="#FFF100" strokeWidth="1.2" />
          <text x="150" y="22" fill="currentColor" fillOpacity="0.45" fontSize="7" fontFamily="monospace">BREEZE // 48K</text>
        </>
      );
    case 'dance':
      return (
        <>
          <ellipse cx="110" cy="68" rx="70" ry="12" fill="none" stroke="currentColor" strokeOpacity="0.4" strokeDasharray="4 3" className={styles.flow} />
          <ellipse cx="110" cy="68" rx="34" ry="6" fill="none" stroke="#FFF100" strokeWidth="1.2" />
          <circle cx="110" cy="24" r="6" fill="none" stroke="#FFF100" strokeWidth="1.5" />
          <path d="M110 30 L110 50 M90 36 L110 38 L132 30 M110 50 L98 66 M110 50 L124 64" stroke="currentColor" strokeWidth="1.6" fill="none" />
          <path d="M48 28 Q64 20 74 34 M146 22 Q162 28 174 18" stroke="#FFF100" strokeOpacity="0.65" strokeWidth="1.2" fill="none" />
          <text x="22" y="20" fill="currentColor" fillOpacity="0.4" fontSize="7" fontFamily="monospace">VMD / BVH / VRMA</text>
        </>
      );
    case 'card_game':
      return (
        <>
          <rect x="46" y="20" width="38" height="52" fill="#1E1E1E" stroke="currentColor" strokeWidth="1.2" transform="rotate(-7 65 46)" />
          <rect x="86" y="16" width="40" height="54" fill="#242424" stroke="#FFF100" strokeWidth="1.5" />
          <text x="106" y="48" textAnchor="middle" fill="#FFF100" fontSize="16" fontFamily="monospace" fontWeight="700">21</text>
          <rect x="132" y="22" width="38" height="52" fill="#1E1E1E" stroke="currentColor" strokeOpacity="0.65" strokeWidth="1.2" transform="rotate(8 151 48)" />
          <circle cx="106" cy="24" r="2" fill="#FFF100" className={styles.pulse} />
        </>
      );
    case 'screen_reading':
      return (
        <>
          <rect x="28" y="16" width="164" height="60" fill="none" stroke="currentColor" strokeOpacity="0.42" strokeWidth="1.2" />
          <line x1="28" y1="26" x2="192" y2="26" stroke="currentColor" strokeOpacity="0.3" />
          <rect x="42" y="34" width="56" height="32" fill="rgba(255,241,0,0.08)" stroke="#FFF100" strokeWidth="1.5" />
          <line x1="44" y1="38" x2="96" y2="38" stroke="#FFF100" strokeWidth="1" className={styles.scan} />
          <path d="M38 30 L46 30 M38 30 L38 38 M102 70 L94 70 M102 70 L102 62" stroke="#FFF100" strokeWidth="1.5" />
          <line x1="112" y1="40" x2="176" y2="40" stroke="currentColor" strokeOpacity="0.55" />
          <line x1="112" y1="50" x2="160" y2="50" stroke="currentColor" strokeOpacity="0.35" />
          <circle cx="70" cy="50" r="3.5" fill="#FFF100" className={styles.pulse} />
        </>
      );
    case 'screen_live':
      return (
        <>
          <rect x="26" y="18" width="114" height="56" fill="none" stroke="currentColor" strokeWidth="1.2" />
          <circle cx="40" cy="30" r="4" fill="#FFF100" className={styles.pulse} />
          <text x="50" y="33" fill="#FFF100" fontSize="9" fontFamily="monospace" fontWeight="700">LIVE</text>
          <path d="M148 34 Q166 46 148 58" fill="none" stroke="#FFF100" strokeWidth="1.5" />
          <path d="M160 26 Q186 46 160 66" fill="none" stroke="#FFF100" strokeOpacity="0.55" strokeWidth="1.5" className={styles.pulse} />
          <polyline points="38,62 60,50 82,56 106,38 128,46" fill="none" stroke="currentColor" strokeOpacity="0.72" strokeWidth="1.3" />
        </>
      );
    case 'screen_awareness':
      return (
        <>
          <circle cx="110" cy="46" r="29" fill="none" stroke="currentColor" strokeOpacity="0.35" strokeDasharray="4 3" className={styles.flow} />
          <circle cx="110" cy="46" r="16" fill="none" stroke="#FFF100" strokeWidth="1.4" />
          <circle cx="110" cy="46" r="4" fill="#FFF100" className={styles.pulse} />
          <line x1="54" y1="46" x2="88" y2="46" stroke="currentColor" strokeOpacity="0.55" />
          <line x1="132" y1="46" x2="166" y2="46" stroke="currentColor" strokeOpacity="0.55" />
          <line x1="110" y1="12" x2="110" y2="26" stroke="#FFF100" />
          <line x1="110" y1="66" x2="110" y2="80" stroke="#FFF100" />
        </>
      );
    case 'daily_brief':
      return (
        <>
          <line x1="26" y1="66" x2="194" y2="66" stroke="currentColor" strokeOpacity="0.35" />
          <rect x="34" y="44" width="28" height="22" fill="currentColor" fillOpacity="0.2" stroke="currentColor" />
          <rect x="70" y="30" width="38" height="36" fill="rgba(255,241,0,0.14)" stroke="#FFF100" strokeWidth="1.4" />
          <rect x="116" y="48" width="26" height="18" fill="currentColor" fillOpacity="0.2" stroke="currentColor" />
          <rect x="150" y="24" width="34" height="42" fill="currentColor" fillOpacity="0.14" stroke="currentColor" />
          <text x="89" y="23" textAnchor="middle" fill="#FFF100" fontSize="8" fontFamily="monospace">BRIEF</text>
        </>
      );
    case 'personal_agent':
      return (
        <>
          <rect x="28" y="22" width="46" height="20" fill="none" stroke="currentColor" strokeWidth="1.2" />
          <rect x="87" y="36" width="46" height="20" fill="rgba(255,241,0,0.12)" stroke="#FFF100" strokeWidth="1.4" />
          <rect x="146" y="50" width="46" height="20" fill="none" stroke="currentColor" strokeWidth="1.2" />
          <path d="M74 32 L87 46 M133 46 L146 60" stroke="#FFF100" strokeWidth="1.4" strokeDasharray="4 2" fill="none" className={styles.flow} />
          <circle cx="87" cy="46" r="2.8" fill="#FFF100" className={styles.pulse} />
          <circle cx="146" cy="60" r="2.8" fill="#FFF100" />
        </>
      );
    case 'computer_use':
      return (
        <>
          <rect x="32" y="18" width="156" height="56" fill="none" stroke="currentColor" strokeOpacity="0.45" strokeWidth="1.2" />
          <rect x="50" y="32" width="46" height="18" fill="rgba(255,241,0,0.12)" stroke="#FFF100" strokeWidth="1.3" />
          <polygon points="92,44 112,54 101,57 98,68" fill="#FFF100" />
          <line x1="114" y1="36" x2="172" y2="36" stroke="currentColor" strokeOpacity="0.45" />
          <line x1="114" y1="46" x2="160" y2="46" stroke="currentColor" strokeOpacity="0.3" />
        </>
      );
    case 'harness_bridge':
    case 'local-models':
      return (
        <>
          <rect x="24" y="28" width="50" height="36" fill="none" stroke="currentColor" strokeWidth="1.2" />
          <text x="49" y="49" textAnchor="middle" fill="currentColor" fontSize="9" fontFamily="monospace">CORE</text>
          <rect x="146" y="28" width="50" height="36" fill="rgba(255,241,0,0.1)" stroke="#FFF100" strokeWidth="1.4" />
          <text x="171" y="49" textAnchor="middle" fill="#FFF100" fontSize="9" fontFamily="monospace">LLM</text>
          <line x1="74" y1="42" x2="146" y2="42" stroke="#FFF100" strokeWidth="1.4" strokeDasharray="6 3" className={styles.flow} />
          <line x1="74" y1="50" x2="146" y2="50" stroke="currentColor" strokeOpacity="0.45" strokeDasharray="3 3" />
          <polygon points="110,36 118,46 110,56 102,46" fill="#191919" stroke="#FFF100" strokeWidth="1.2" />
        </>
      );
    case 'coding_sessions':
      return (
        <>
          <rect x="28" y="18" width="164" height="56" fill="none" stroke="currentColor" strokeWidth="1.2" />
          <text x="42" y="40" fill="#FFF100" fontSize="11" fontFamily="monospace" fontWeight="700">&gt;_</text>
          <line x1="64" y1="36" x2="146" y2="36" stroke="currentColor" strokeOpacity="0.7" strokeWidth="1.5" />
          <line x1="42" y1="50" x2="122" y2="50" stroke="currentColor" strokeOpacity="0.4" />
          <rect x="136" y="48" width="44" height="16" fill="#FFF100" />
          <text x="158" y="59" textAnchor="middle" fill="#161616" fontSize="8" fontFamily="monospace" fontWeight="700">HOOK</text>
        </>
      );
    case 'external_access':
      return (
        <>
          <circle cx="110" cy="46" r="14" fill="rgba(255,241,0,0.12)" stroke="#FFF100" strokeWidth="1.5" />
          {[
            [44, 24],
            [176, 24],
            [44, 68],
            [176, 68],
          ].map(([x, y], i) => (
            <g key={i}>
              <line x1={x} y1={y} x2="110" y2="46" stroke="currentColor" strokeOpacity="0.45" strokeDasharray="3 3" className={styles.flow} />
              <rect x={x! - 10} y={y! - 7} width="20" height="14" fill="#1D1D1D" stroke="currentColor" strokeWidth="1.2" />
            </g>
          ))}
        </>
      );
    case 'motion_generation':
      return (
        <>
          <rect x="24" y="34" width="60" height="24" fill="none" stroke="currentColor" strokeWidth="1.2" />
          <text x="54" y="49" textAnchor="middle" fill="currentColor" fontSize="9" fontFamily="monospace">TXT</text>
          <path d="M88 46 L120 46" stroke="#FFF100" strokeWidth="1.6" strokeDasharray="5 3" className={styles.flow} />
          <polygon points="120,42 128,46 120,50" fill="#FFF100" />
          <circle cx="158" cy="28" r="5" fill="none" stroke="#FFF100" strokeWidth="1.4" />
          <path d="M158 33 L158 52 M144 40 L172 36 M158 52 L148 68 M158 52 L170 66" stroke="#FFF100" strokeWidth="1.5" fill="none" />
        </>
      );
    case 'motion_capture':
    default:
      return (
        <>
          <rect x="28" y="24" width="64" height="44" fill="none" stroke="currentColor" strokeWidth="1.2" />
          <polygon points="54,38 54,54 68,46" fill="#FFF100" />
          <line x1="98" y1="46" x2="124" y2="46" stroke="#FFF100" strokeDasharray="3 2" strokeWidth="1.4" className={styles.flow} />
          <circle cx="158" cy="28" r="5" fill="none" stroke="currentColor" strokeWidth="1.4" />
          <path d="M158 33 L158 52 M144 40 L172 40 M158 52 L148 68 M158 52 L168 68" stroke="currentColor" strokeWidth="1.4" fill="none" />
          <circle cx="144" cy="40" r="2.4" fill="#FFF100" className={styles.pulse} />
          <circle cx="172" cy="40" r="2.4" fill="#FFF100" className={styles.pulse} />
          <circle cx="158" cy="52" r="2.4" fill="#FFF100" />
        </>
      );
  }
}

export function CodexSchematic({ id, compact = false, className }: SchematicProps) {
  return (
    <svg
      viewBox="0 0 220 92"
      className={`${styles.svg} ${className ?? ''}`}
      role="img"
      aria-hidden="true"
      style={compact ? { height: 68 } : { height: 92 }}
    >
      <defs>
        <pattern id={`grid-${id}`} width="16" height="16" patternUnits="userSpaceOnUse">
          <path d="M 16 0 L 0 0 0 16" fill="none" stroke="currentColor" strokeOpacity="0.06" strokeWidth="0.8" />
        </pattern>
      </defs>
      <rect width="220" height="92" fill={`url(#grid-${id})`} />
      <path d="M4 12 L4 4 L12 4 M208 4 L216 4 L216 12 M4 80 L4 88 L12 88 M208 88 L216 88 L216 80" fill="none" stroke="currentColor" strokeOpacity="0.28" strokeWidth="1" />
      {glyphFor(id)}
    </svg>
  );
}

/** Wide Endfield blueprint diagrams for Overview & Core Concepts pages (640x190). */
export function ConceptDiagram({ kind, en }: { kind: 'arch' | 'desktop' | 'engine' | 'privacy'; en?: boolean }) {
  return (
    <svg viewBox="0 0 640 190" className={styles.svg} role="img" aria-label={kind}>
      <defs>
        <pattern id={`diag-grid-${kind}`} width="24" height="24" patternUnits="userSpaceOnUse">
          <path d="M 24 0 L 0 0 0 24" fill="none" stroke="#ffffff" strokeOpacity="0.04" strokeWidth="1" />
        </pattern>
      </defs>
      <rect width="640" height="190" fill="#121212" />
      <rect width="640" height="190" fill={`url(#diag-grid-${kind})`} />
      <path d="M8 20 L8 8 L20 8 M620 8 L632 8 L632 20 M8 170 L8 182 L20 182 M620 182 L632 182 L632 170" fill="none" stroke="#FFF100" strokeOpacity="0.55" strokeWidth="1.2" />

      {kind === 'arch' && (
        <>
          <text x="20" y="26" fill="#787878" fontSize="9" fontFamily="monospace">SYS.TOPOLOGY // LOCAL-FIRST ARCHITECTURE</text>
          {/* Left: Desktop Avatar */}
          <rect x="26" y="48" width="156" height="106" fill="#1b1b1b" stroke="#444" strokeWidth="1.2" />
          <rect x="26" y="48" width="156" height="22" fill="#242424" />
          <text x="36" y="63" fill="#FFF100" fontSize="10" fontFamily="monospace" fontWeight="700">01 // DESKTOP</text>
          <text x="36" y="90" fill="#ededed" fontSize="12" fontWeight="600">{en ? '3D Character & HUD' : '3D 角色与桌面浮层'}</text>
          <text x="36" y="110" fill="#9a9a9a" fontSize="10">{en ? 'Metal / Vulkan Renderer' : 'Metal / Vulkan 原生渲染'}</text>
          <text x="36" y="128" fill="#9a9a9a" fontSize="10">{en ? 'Quick Wheel · Window Play' : '快捷轮盘 · 窗沿互动 · 牌桌'}</text>
          <circle cx="168" cy="59" r="3" fill="#FFF100" className={styles.pulse} />

          {/* Center: agentd Brain */}
          <rect x="236" y="40" width="168" height="122" fill="rgba(255,241,0,0.06)" stroke="#FFF100" strokeWidth="1.4" />
          <rect x="236" y="40" width="168" height="24" fill="#FFF100" />
          <text x="248" y="56" fill="#141414" fontSize="10" fontFamily="monospace" fontWeight="800">02 // AGENTD CORE</text>
          <text x="248" y="84" fill="#ededed" fontSize="12.5" fontWeight="700">{en ? 'Local Brain & Memory' : '本机中枢与记忆'}</text>
          <text x="248" y="104" fill="#c8c8c8" fontSize="10">{en ? 'SQLite Memory & History' : 'SQLite 记忆 · 对话 · 简报'}</text>
          <text x="248" y="122" fill="#c8c8c8" fontSize="10">{en ? '15 Independent Plug-ins' : '15 项独立插件（按需开启）'}</text>
          <text x="248" y="140" fill="#FFF100" fontSize="10">{en ? 'Built-in Breeze Voice' : '内置本机 Breeze 语音引擎'}</text>

          {/* Right: Models & Services */}
          <rect x="458" y="48" width="156" height="106" fill="#1b1b1b" stroke="#444" strokeWidth="1.2" />
          <rect x="458" y="48" width="156" height="22" fill="#242424" />
          <text x="468" y="63" fill="#5eead4" fontSize="10" fontFamily="monospace" fontWeight="700">03 // OPTIONAL</text>
          <text x="468" y="90" fill="#ededed" fontSize="12" fontWeight="600">{en ? 'Models & Extensions' : '模型与可选外接'}</text>
          <text x="468" y="110" fill="#9a9a9a" fontSize="10">{en ? 'Cloud API / Ollama / LM Studio' : '云端 API / Ollama 本地'}</text>
          <text x="468" y="128" fill="#9a9a9a" fontSize="10">{en ? 'Claude Code / Codex / GPU TTS' : 'Claude Code · Codex · 动捕'}</text>

          {/* Connecting animated buses */}
          <line x1="182" y1="98" x2="236" y2="98" stroke="#FFF100" strokeWidth="1.6" strokeDasharray="6 4" className={styles.flow} />
          <line x1="404" y1="98" x2="458" y2="98" stroke="#5eead4" strokeWidth="1.6" strokeDasharray="6 4" className={styles.flow} />
        </>
      )}

      {kind === 'desktop' && (
        <>
          <text x="20" y="26" fill="#787878" fontSize="9" fontFamily="monospace">UX.LAYERS // 3-TIER DESKTOP CONTROLS</text>
          {[
            { x: 24, n: 'L1', color: '#FFF100', t: en ? 'Hover Actions' : '悬停角色键', d1: en ? 'Speak / Type / Look' : '按住说话 · 快速输入 · 看屏幕', d2: en ? 'Zero menu hunting' : '鼠标移到她身边即用' },
            { x: 224, n: 'L2', color: '#ededed', t: en ? 'Right-Click Wheel' : '右键快捷轮盘', d1: en ? 'Dance · Cards · Live' : '跳舞 · 打牌 · 实时协作 · 拍照', d2: en ? 'Or press Ctrl+Alt+R' : '右键或按快捷键随时展开' },
            { x: 424, n: 'L3', color: '#5eead4', t: en ? 'Main Window & ⌘K' : '主控台与 ⌘K 搜索', d1: en ? 'Watch Menu · Skill Tree' : '手表主页 · 功能树 · 终端指南', d2: en ? 'Tray icon & global search' : '托盘图标与任意关键词直达' },
          ].map((b) => (
            <g key={b.n}>
              <rect x={b.x} y="46" width="192" height="114" fill="#1b1b1b" stroke="#3c3c3c" />
              <line x1={b.x} y1="46" x2={b.x + 192} y2="46" stroke={b.color} strokeWidth="2.5" />
              <text x={b.x + 14} y="70" fill={b.color} fontSize="10" fontFamily="monospace" fontWeight="700">LAYER {b.n}</text>
              <text x={b.x + 14} y="96" fill="#ededed" fontSize="14" fontWeight="700">{b.t}</text>
              <text x={b.x + 14} y="122" fill="#bdbdbd" fontSize="11">{b.d1}</text>
              <text x={b.x + 14} y="142" fill="#828282" fontSize="10">{b.d2}</text>
            </g>
          ))}
        </>
      )}

      {kind === 'engine' && (
        <>
          <text x="20" y="26" fill="#787878" fontSize="9" fontFamily="monospace">ENGINE.ROUTE // KERNEL &amp; VOICE CHOICES</text>
          <rect x="26" y="48" width="276" height="112" fill="#1b1b1b" stroke="#FFF100" strokeOpacity="0.6" />
          <text x="40" y="70" fill="#FFF100" fontSize="10" fontFamily="monospace" fontWeight="700">AI ENGINE // WHO ANSWERS</text>
          <text x="40" y="96" fill="#ededed" fontSize="11" fontWeight="600">{en ? '• Pi (Default): Cloud API / ChatGPT / Ollama' : '• 内置 Pi：云端 API / ChatGPT / Ollama'}</text>
          <text x="40" y="120" fill="#bdbdbd" fontSize="10.5">{en ? '• External: Local Claude Code / Codex / ACP' : '• 外部内核：复用 Claude Code / Codex'}</text>
          <text x="40" y="144" fill="#828282" fontSize="10">{en ? 'Keys stored in OS Keychain / DPAPI only' : '密钥仅存系统钥匙串 / DPAPI，不写明文'}</text>

          <rect x="338" y="48" width="276" height="112" fill="#1b1b1b" stroke="#5eead4" strokeOpacity="0.55" />
          <text x="352" y="70" fill="#5eead4" fontSize="10" fontFamily="monospace" fontWeight="700">VOICE ENGINE // HOW SHE SPEAKS</text>
          <text x="352" y="96" fill="#ededed" fontSize="11" fontWeight="600">{en ? '• Local Breeze: One-time ~3.6GB download' : '• 本机 Breeze：点一次下载底模即可发声'}</text>
          <text x="352" y="120" fill="#bdbdbd" fontSize="10.5">{en ? '• Cloud / Self-host: OpenAI or GPT-SoVITS' : '• 云端 / 自建：OpenAI 或 GPT-SoVITS'}</text>
          <text x="352" y="144" fill="#828282" fontSize="10">{en ? 'Switch anytime in Features › Voice' : '随时可在「功能 › 语音」中切换'}</text>
        </>
      )}

      {kind === 'privacy' && (
        <>
          <text x="20" y="26" fill="#787878" fontSize="9" fontFamily="monospace">SEC.BOUNDARY // PRIVACY &amp; SAFETY GUARANTEES</text>
          {[
            { x: 24, t: en ? 'Off = Zero Work' : '关闭即零运行', d: en ? 'Disabled plug-ins do zero polling or calls' : '未开启或隐藏角色时不轮询、不耗额度' },
            { x: 178, t: en ? 'Exclusion List' : '排除与脱敏', d: en ? 'Password boxes & blacklisted apps never read' : '密码框永不读取，敏感字段发前自动遮蔽' },
            { x: 332, t: en ? 'Approval Cards' : '确认卡授权', d: en ? 'Config & external actions ask before applying' : '改配置与敏感动作必须你点确认才执行' },
            { x: 486, t: en ? 'Instant Stop' : '一动即停', d: en ? 'Move mouse or press Stop to take over' : '电脑操作时你一动鼠标键盘立刻暂停' },
          ].map((item, i) => (
            <g key={i}>
              <rect x={item.x} y="52" width="134" height="106" fill="#1b1b1b" stroke="#3c3c3c" />
              <circle cx={item.x + 18} cy="72" r="4" fill="#FFF100" className={i === 0 ? styles.pulse : undefined} />
              <text x={item.x + 30} y="76" fill="#FFF100" fontSize="9" fontFamily="monospace">0{i + 1}</text>
              <text x={item.x + 14} y="102" fill="#ededed" fontSize="12.5" fontWeight="700">{item.t}</text>
              <foreignObject x={item.x + 14} y="112" width="108" height="40">
                <div style={{ color: '#9c9c9c', fontSize: 10, lineHeight: 1.4 }}>{item.d}</div>
              </foreignObject>
            </g>
          ))}
        </>
      )}
    </svg>
  );
}
