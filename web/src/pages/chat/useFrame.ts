import { useRef, useState } from 'react';
import type { SwapAsk } from './ConvDialogs';
import type { ChatCharacter } from './useChatData';

/** The swap card: `ask` shows it for `who` and settles with the user's answer. */
export function useSwapAsk(chars: ChatCharacter[], present: string | null) {
  const [swapAsk, setSwapAsk] = useState<SwapAsk | null>(null);
  const settle = useRef<((yes: boolean) => void) | null>(null);
  const ask = (who: ChatCharacter, text: string) =>
    new Promise<boolean>((resolve) => {
      settle.current = resolve;
      setSwapAsk({ who, from: chars.find((c) => c.id === present) ?? null, text });
    });
  const answer = (yes: boolean) => {
    settle.current?.(yes);
    settle.current = null;
    setSwapAsk(null);
  };
  return { swapAsk, ask, answer };
}
