import { politeFetch, type Fetcher } from "../http.js";
import { toIsbn13 } from "../isbn.js";
import { looksJapanese } from "../normalize.js";
import type { Edition, Lang } from "../types.js";

const BASE = "https://ndlsearch.ndl.go.jp/api/opensearch";
export const NDL_ATTRIBUTION = "書誌データ: 国立国会図書館サーチ（https://ndlsearch.ndl.go.jp/）";

export const decode = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .trim();

const all = (block: string, re: RegExp) => [...block.matchAll(re)].map((m) => decode(m[1]!));

/** Original title from a description such as "原タイトル: INFLUENCE 原著第5版の翻訳". */
export function originalTitleFrom(descriptions: string[]): string | undefined {
  for (const d of descriptions) {
    const m = d.match(/^原タイトル\s*[:：]\s*(.+)$/);
    if (m) {
      return m[1]!
        .replace(/\s+原著.*$/, "")
        .replace(/\.\s*\d+(st|nd|rd|th)\s+ed\.?$/i, "")
        .replace(/\s*\.\s*$/, "")
        .trim();
    }
  }
  return undefined;
}

/**
 * NDL OpenSearch does not expose the text language, so infer it: Japanese
 * script published in Japan is Japanese, Latin script is treated as English.
 */
function langOf(title: string, place?: string): Lang {
  if (looksJapanese(title)) return place === "JP" || /[\u3040-\u30ff]/u.test(title) ? "ja" : "other";
  return /^[\p{Script=Latin}\d\s\p{P}\p{S}]+$/u.test(title) ? "en" : "other";
}

export const NDL_ISBN_CAP = 5;
export const NDL_TITLE_CAP = 200;
export const NDL_TRANSLATION_CAP = 50;

export function parseNdlOpenSearch(xml: string): { total?: number; returned: number; editions: Edition[] } {
  const totalMatch = xml.match(/<openSearch:totalResults>(\d+)</)?.[1];
  const total = totalMatch === undefined ? undefined : Number(totalMatch);
  const rawItems = xml.split("<item>").slice(1);
  const editions: Edition[] = [];
  for (const raw of rawItems) {
    const item = raw.split("</item>")[0]!;
    if (!/<category>図書<\/category>/.test(item)) continue;
    const title = all(item, /<dc:title>([^<]+)<\/dc:title>/g)[0];
    if (!title) continue;
    const isbns = all(item, /<dc:identifier xsi:type="dcndl:ISBN">([^<]+)</g)
      .map(toIsbn13)
      .filter((x): x is string => !!x);
    const place = all(item, /<dcndl:publicationPlace>([^<]+)</g)[0];
    const issued = all(item, /<dcterms:issued>([^<]+)</g)[0] ?? all(item, /<dc:date[^>]*>([^<]+)</g)[0];
    const base: Omit<Edition, "isbn13"> = {
      title,
      authors: all(item, /<dc:creator>([^<]+)<\/dc:creator>/g),
      publisher: all(item, /<dc:publisher>([^<]+)</g)[0],
      year: issued ? Number(issued.slice(0, 4)) || undefined : undefined,
      lang: langOf(title, place),
      originalTitle: originalTitleFrom(all(item, /<dc:description>([^<]+)<\/dc:description>/g)),
      source: "ndl",
      url: all(item, /<link>([^<]+)<\/link>/g)[0],
    };
    if (isbns.length === 0) editions.push(base);
    for (const isbn13 of new Set(isbns)) editions.push({ ...base, isbn13 });
  }
  return { total, returned: rawItems.length, editions };
}

async function search(params: Record<string, string>, f: Fetcher) {
  const p = new URLSearchParams({ dpid: "iss-ndl-opac", ...params });
  const res = await f(`${BASE}?${p}`);
  return parseNdlOpenSearch(await res.text());
}

export const ndlByIsbn = (isbn13: string, f: Fetcher = politeFetch) => search({ isbn: isbn13, cnt: String(NDL_ISBN_CAP) }, f);

/** Title search is a substring match with weak ranking, so fetch books wide and filter locally. */
export const ndlByTitle = (title: string, author: string | undefined, f: Fetcher = politeFetch) =>
  search({ mediatype: "books", title, ...(author ? { creator: author } : {}), cnt: String(NDL_TITLE_CAP) }, f);

/** Japanese translations of a foreign work: same author, any field mentioning the original title. */
export const ndlTranslations = (originalTitle: string, authorKey: string, f: Fetcher = politeFetch) =>
  search({ mediatype: "books", any: originalTitle, creator: authorKey, cnt: String(NDL_TRANSLATION_CAP) }, f);
