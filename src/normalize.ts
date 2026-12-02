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
  const cut = t.split(/\s[:\-–—]\s|[:：]|[;；]\s|,\s+or,\s|\s?\(|\s\/\s|―|─/iu)[0]!;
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

const KANJI_DIGIT: Record<string, number> = { 〇: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/** "十一" -> 11, "二十三" -> 23, "百" -> 100; undefined if not a kanji numeral. */
export function kanjiNumber(s: string): number | undefined {
  if (!/^[〇一二三四五六七八九十百]+$/.test(s)) return undefined;
  let total = 0;
  let cur = 0;
  for (const c of s) {
    if (c === "百" || c === "十") {
      total += (cur || 1) * (c === "百" ? 100 : 10);
      cur = 0;
    } else cur = cur * 10 + KANJI_DIGIT[c]!;
  }
  return total + cur;
}

const volNum = (raw: string): string => {
  if (/^[上中下]$/.test(raw)) return raw;
  const n = /^\d+$/.test(raw) ? Number(raw) : kanjiNumber(raw);
  return n === undefined ? raw : String(n);
};

/**
 * Volume or issue marker in a title, normalized ("2023-1", "v3", "v上"), so that
 * owning January's issue or volume 1 is not mistaken for owning another one.
 */
export function volumeKey(title: string): string | undefined {
  const t = title.normalize("NFKC");
  const issue = t.match(/(\d{4})\s*年\s*(\d{1,2})\s*月(?:号)?/);
  if (issue) return `${issue[1]}-${Number(issue[2])}`;
  const N = "(\\d{1,3}|[〇一二三四五六七八九十百]{1,4}|[上中下])";
  const m =
    t.match(new RegExp(`\\(\\s*${N}\\s*(?:巻)?\\s*\\)`)) ??
    t.match(new RegExp(`第\\s*${N}\\s*巻`)) ??
    t.match(new RegExp(`${N}\\s*巻`)) ??
    t.match(/\b(?:vol(?:ume)?\.?|book|part)\s*(\d{1,3})\b/i);
  return m ? `v${volNum(m[1]!)}` : undefined;
}
