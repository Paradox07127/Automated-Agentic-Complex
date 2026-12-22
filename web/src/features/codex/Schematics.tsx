// Pure geometric Endfield-inspired industrial SVG blueprints for capabilities, guides, and core concept diagrams.
// Zero copyrighted game textures: crisp structural vectors, coordinate ticks, contour arcs, and #FFF100 highlights.
import { useEffect, useRef, useState } from 'react';
import type { PluginId } from '../../../../protocol/plugins/plugins.generated.mts';
import styles from './Schematics.module.css';

interface SchematicProps {
  id: PluginId;
  compact?: boolean;
  className?: string;
}

function glyphFor(id: PluginId) {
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

/** Out of view or in a hidden window nothing shows the endless animations, so they are paused; each frame of one restyles and repaints the SVG. */
function usePaused() {
  const ref = useRef<SVGSVGElement>(null);
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node || typeof IntersectionObserver === 'undefined') return;
    let inView = true;
    const update = () => setPaused(!inView || document.visibilityState === 'hidden');
    const observer = new IntersectionObserver((entries) => {
      inView = entries.some((e) => e.target === node && e.isIntersecting);
      update();
    });
    observer.observe(node);
    document.addEventListener('visibilitychange', update);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', update);
    };
  }, []);
  return [ref, paused] as const;
}

export function CodexSchematic({ id, compact = false, className }: SchematicProps) {
  const [ref, paused] = usePaused();
  return (
    <svg
      ref={ref}
      data-paused={paused || undefined}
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
