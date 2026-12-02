/** Comparable form: NFKC, lowercase, no punctuation or spaces. */
export function norm(s: string): string {
  return s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

/** Main title without subtitle, edition or series noise. */
export function coreTitle(s: string): string {
  const t = s.normalize("NFKC");
  // NFKC has already turned full-width （ into (, so cut at any opening parenthesis.
  const cut = t.split(/\s[:\-–—]\s|[:：]|\s?\(|\s\/\s|―|─/u)[0]!;
  return norm((cut.trim() ? cut : t).replace(/^(the|a|an)\s+/i, ""));
}

/** Family-name-ish key for an author string in either "Last, First" or "First Last" form. */
export function authorKeys(a: string): string[] {
  const t = a.normalize("NFKC").replace(/\(.*?\)|（.*?）|[\d\-]{4,}/g, "").trim();
  if (!t) return [];
  const keys = new Set<string>();
  if (t.includes(",")) {
    keys.add(norm(t.split(",")[0]!));
  } else {
    const parts = t.split(/\s+/).filter(Boolean);
    if (parts.length > 1) {
      keys.add(norm(parts[parts.length - 1]!));
      keys.add(norm(parts[0]!));
    } else {
      keys.add(norm(t));
    }
  }
  return [...keys].filter((k) => k.length > 0);
}

export function authorsOverlap(a: string[], b: string[]): boolean {
  const ka = new Set(a.flatMap(authorKeys));
  if (ka.size === 0) return false;
  return b.flatMap(authorKeys).some((k) => ka.has(k) || [...ka].some((x) => cjkPrefix(x, k)));
}

/** "夏目漱石" vs family name "夏目": Japanese names are often written without a separator. */
function cjkPrefix(x: string, y: string): boolean {
  if (!looksJapanese(x) || !looksJapanese(y)) return false;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 2 && long.startsWith(short);
}

export function sameTitle(a: string, b: string): boolean {
  const x = coreTitle(a);
  const y = coreTitle(b);
  return x.length > 0 && x === y;
}

export function looksJapanese(s: string): boolean {
  return /[\u3040-\u30ff\u3400-\u9fff]/u.test(s);
}
