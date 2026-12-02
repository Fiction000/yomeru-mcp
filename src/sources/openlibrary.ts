import { politeFetch, type Fetcher } from "../http.js";
import { toIsbn13 } from "../isbn.js";
import type { Edition, Lang } from "../types.js";

const BASE = "https://openlibrary.org";
export const OPENLIBRARY_ATTRIBUTION = "Bibliographic data: Open Library (https://openlibrary.org/)";

const langOf = (codes?: string[]): Lang =>
  codes?.includes("eng") ? "en" : codes?.includes("jpn") ? "ja" : "other";

/** English-language registration groups (0, 1) and the US 979-8 range. */
const englishGroup = (isbn13: string) => /^978[01]|^9798/.test(isbn13);

interface SearchDoc {
  key: string;
  title: string;
  subtitle?: string;
  author_name?: string[];
  isbn?: string[];
  language?: string[];
  first_publish_year?: number;
}

export function parseOlSearch(json: { docs?: SearchDoc[] }): Edition[] {
  return (json.docs ?? []).map((d) => {
    const isbns = [...new Set((d.isbn ?? []).map(toIsbn13).filter((x): x is string => !!x))].filter(englishGroup);
    return {
      title: d.title,
      authors: d.author_name ?? [],
      year: d.first_publish_year,
      lang: langOf(d.language),
      isbn13: isbns.sort()[0],
      source: "openlibrary" as const,
      url: `${BASE}${d.key}`,
    };
  });
}

export async function olSearch(title: string, author: string | undefined, f: Fetcher = politeFetch): Promise<Edition[]> {
  const p = new URLSearchParams({ title, fields: "key,title,subtitle,author_name,isbn,language,first_publish_year", limit: "10" });
  if (author) p.set("author", author);
  const res = await f(`${BASE}/search.json?${p}`);
  return parseOlSearch((await res.json()) as { docs?: SearchDoc[] });
}

interface OlEdition {
  title: string;
  authors?: { key: string }[];
  publishers?: string[];
  publish_date?: string;
  languages?: { key: string }[];
  key: string;
}

/** Edition by ISBN, or undefined when Open Library has no such edition. */
export async function olByIsbn(isbn13: string, f: Fetcher = politeFetch): Promise<Edition | undefined> {
  const res = await f(`${BASE}/isbn/${isbn13}.json`);
  if (res.status === 404 || !(res.headers.get("content-type") ?? "").includes("json")) return undefined;
  const e = (await res.json()) as OlEdition;
  const authors: string[] = [];
  for (const a of e.authors?.slice(0, 3) ?? []) {
    const r = await f(`${BASE}${a.key}.json`);
    if (r.ok) authors.push(((await r.json()) as { name?: string }).name ?? "");
  }
  return {
    isbn13,
    title: e.title,
    authors: authors.filter(Boolean),
    publisher: e.publishers?.[0],
    year: Number(e.publish_date?.match(/\d{4}/)?.[0]) || undefined,
    lang: langOf(e.languages?.map((l) => l.key.split("/").pop()!)),
    source: "openlibrary",
    url: `${BASE}${e.key}`,
  };
}
