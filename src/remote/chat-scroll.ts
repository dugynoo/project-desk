// Chat po návrate na stránku príde celý odznova; čitateľ, ktorý bol vyššie, má ostať pri svojej správe.

/** Správa chatu v súradniciach obsahu (0 = začiatok chatu). */
export interface ChatBox {
  text: string;
  top: number;
  bottom: number;
}

/**
 * Nový `scrollTop`, pri ktorom je prvá predtým viditeľná správa na rovnakom mieste. Pri opakovanom texte
 * berie výskyt najbližšie k pôvodnej pozícii. `null`, ak tá správa v novom obsahu nie je.
 */
export function keepScroll(before: ChatBox[], scrollTop: number, after: ChatBox[]): number | null {
  const anchor = before.find((b) => b.bottom > scrollTop);
  if (!anchor) return null;
  let best: ChatBox | null = null;
  for (const a of after) {
    if (a.text !== anchor.text) continue;
    if (!best || Math.abs(a.top - anchor.top) < Math.abs(best.top - anchor.top)) best = a;
  }
  return best ? best.top + (scrollTop - anchor.top) : null;
}
