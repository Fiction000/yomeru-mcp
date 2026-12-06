import { politeFetch, type Fetcher } from "../http.js";
import type { Lang, LibraryState, ReadOption } from "../types.js";

const BASE = "https://api.calil.jp";
export const CALIL_ATTRIBUTION = "図書館の蔵書情報: カーリル（https://calil.jp/）";
/** The check API returns a status, a reservation page and per-branch states. It has no hold count. */
export const CALIL_QUEUE_NOTE = "予約件数は図書館で確認（カーリルの API は予約件数を返さない）。予約は各館の reserveUrl から。";

const STATES: Record<string, LibraryState> = {
  貸出可: "available",
  蔵書あり: "held_unknown_state",
  館内のみ: "in_library_only",
  貸出中: "on_loan",
  予約中: "reserved",
  準備中: "other",
  休館中: "closed",
  蔵書なし: "not_held",
};

export const toLibraryState = (raw: string): LibraryState => STATES[raw] ?? "other";

interface CheckResponse {
  session: string;
  continue: 0 | 1;
  books: Record<string, Record<string, { status: "OK" | "Cache" | "Running" | "Error"; reserveurl: string; libkey: Record<string, string> }>>;
}

export const CALIL_ISBN_CAP = 10;

export interface CalilResult {
  options: ReadOption[];
  /** systemid -> isbn13 pairs that never finished or errored. Unknown, not absent. */
  unresolved: string[];
}

export interface CalilCheckResult extends CalilResult {
  examinedIsbns: number;
  totalIsbns: number;
}

export function readCheck(
  r: CheckResponse,
  langByIsbn: Map<string, { isbn13: string; lang: Lang }>,
  fetchedAt: string,
  requestedSystems: string[] = [],
): CalilResult {
  const options: ReadOption[] = [];
  const unresolved: string[] = [];
  // A requested ISBN x system pair missing from the answer is unknown, not "not held".
  for (const isbn of langByIsbn.keys()) {
    for (const sys of requestedSystems) {
      if (!r.books?.[isbn]?.[sys]) unresolved.push(`${sys}:${isbn}:missing`);
    }
  }
  for (const [isbn, systems] of Object.entries(r.books ?? {})) {
    const meta = langByIsbn.get(isbn);
    if (!meta) continue;
    for (const [systemId, s] of Object.entries(systems)) {
      if (s.status === "Running" || s.status === "Error") {
        unresolved.push(`${systemId}:${meta.isbn13}:${s.status}`);
        continue;
      }
      for (const [branch, raw] of Object.entries(s.libkey ?? {})) {
        const state = toLibraryState(raw);
        if (state === "not_held") continue;
        options.push({
          kind: "library",
          isbn13: meta.isbn13,
          lang: meta.lang,
          systemId,
          branch,
          state,
          rawState: raw,
          reserveUrl: /^https?:\/\//i.test(s.reserveurl ?? "") ? s.reserveurl : undefined,
          calilUrl: `https://calil.jp/book/${isbn}`,
          source: "calil",
          fetchedAt,
        });
      }
    }
  }
  return { options, unresolved };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Polls until Calil reports completion or the budget runs out. Pairs still
 * Running at the deadline are returned as unresolved.
 */
export async function calilCheck(
  appkey: string,
  systemIds: string[],
  editions: { isbn13: string; lang: Lang }[],
  opts: { budgetMs?: number; fetcher?: Fetcher } = {},
): Promise<CalilCheckResult> {
  const f = opts.fetcher ?? politeFetch;
  const deadline = Date.now() + (opts.budgetMs ?? 25000);
  const uniqueIsbns = [...new Set(editions.map((e) => e.isbn13))];
  const isbns = uniqueIsbns.slice(0, CALIL_ISBN_CAP);
  const byIsbn = new Map(editions.filter((e) => isbns.includes(e.isbn13)).map((e) => [e.isbn13, e]));
  let url = `${BASE}/check?appkey=${encodeURIComponent(appkey)}&isbn=${isbns.join(",")}&systemid=${systemIds.map(encodeURIComponent).join(",")}&format=json&callback=no`;
  for (;;) {
    const res = await f(url);
    const r = (await res.json()) as CheckResponse;
    const fetchedAt = new Date().toISOString();
    if (r.continue === 0 || Date.now() + 2000 > deadline) {
      return { ...readCheck(r, byIsbn, fetchedAt, systemIds), examinedIsbns: isbns.length, totalIsbns: uniqueIsbns.length };
    }
    await sleep(2000);
    url = `${BASE}/check?appkey=${encodeURIComponent(appkey)}&session=${encodeURIComponent(r.session)}&format=json&callback=no`;
  }
}

export interface CalilLibrary {
  systemid: string;
  systemname: string;
  formal: string;
  pref: string;
  city: string;
}

export async function calilLibraries(appkey: string, pref: string, city: string | undefined, f: Fetcher = politeFetch): Promise<CalilLibrary[]> {
  const p = new URLSearchParams({ appkey, pref, format: "json", callback: "" });
  if (city) p.set("city", city);
  const res = await f(`${BASE}/library?${p}`);
  return (await res.json()) as CalilLibrary[];
}
