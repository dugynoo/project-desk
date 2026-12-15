/** Rozpísané správy podľa session: ostanú po prepnutí session aj po návrate do appky. */
export type Drafts = Record<string, string>;

export function parseDrafts(raw: string | null): Drafts {
  try {
    const v: unknown = JSON.parse(raw ?? "{}");
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    return Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === "string" && e[1] !== ""));
  } catch {
    return {};
  }
}

/** Prázdny koncept (aj len medzery) sa zmaže. */
export function withDraft(drafts: Drafts, id: string, text: string): Drafts {
  const next = { ...drafts };
  if (text.trim()) next[id] = text;
  else delete next[id];
  return next;
}

export function pruneDrafts(drafts: Drafts, ids: Iterable<string>): Drafts {
  const keep = new Set(ids);
  return Object.fromEntries(Object.entries(drafts).filter(([id]) => keep.has(id)));
}
