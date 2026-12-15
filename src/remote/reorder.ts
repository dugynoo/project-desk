// Ťahanie v zozname mobilu: kam sa položka pustí a lokálne poradie do príchodu snapshotu.

/** Riadok v súradniciach obrazovky (`getBoundingClientRect`). */
export interface RowBox {
  id: string;
  top: number;
  bottom: number;
}

/**
 * Riadok pod `y` (horná polovica = pred neho, dolná = za neho). `null` mimo riadkov (nad prvým, pod posledným)
 * a keď by sa ťahaný riadok pustil sám na seba: pustenie mimo zoznamu nič nepresunie.
 */
export function dropTarget(rows: RowBox[], y: number, dragged: string): { to: string; after: boolean } | null {
  const row = rows.find((r) => y >= r.top && y < r.bottom);
  if (!row || row.id === dragged) return null;
  return { to: row.id, after: y >= (row.top + row.bottom) / 2 };
}

/** Nové pole s `id` pred alebo za `to`; neznáme ID alebo presun na seba vráti pôvodné pole. */
export function reorder<T extends { id: string }>(list: T[], id: string, to: string, after: boolean): T[] {
  const item = list.find((x) => x.id === id);
  if (!item || id === to || !list.some((x) => x.id === to)) return list;
  const rest = list.filter((x) => x !== item);
  rest.splice(rest.findIndex((x) => x.id === to) + (after ? 1 : 0), 0, item);
  return rest;
}
